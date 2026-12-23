import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getExportTools, parseFcpTranslationReport } from "../../src/tools/export.js";
import { getEditorRequestTools } from "../../src/tools/editor-requests.js";

const bridgeOptions: BridgeOptions = { timeoutMs: 5_000 };
const mockedSendCommand = vi.mocked(sendCommand);
let root: string;

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), "premiere-long-export-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("long host export receipts", () => {
  it.each([
    { existing: true, overwrite: undefined },
    { existing: true, overwrite: true },
    { existing: false, overwrite: false },
    { existing: true, overwrite: false },
  ])("checks the XML destination again inside Premiere ($existing, $overwrite)", async ({ existing, overwrite }) => {
    const output_path = join(root, 'cut "1".xml');
    let size = existing ? 3 : 0;
    const write = vi.fn((path: string) => { expect(path).toBe(output_path); size = 42; });
    class File {
      parent = { exists: true };
      constructor(readonly fsName: string) {}
      get exists() { return size > 0; }
      get length() { return size; }
    }
    mockedSendCommand.mockImplementationOnce(async script => JSON.parse(String(runInNewContext(
      getHelpersSource() + "\n" + script,
      { File, app: { project: { activeSequence: { exportAsFinalCutProXML: write } } } },
    ))));
    const result = await runWithUndoTracking(true, () =>
      getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path, overwrite }));
    if (existing && overwrite === false) {
      expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
      expect(write).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ success: true, data: { replacedExisting: existing } });
      expect(write).toHaveBeenCalledOnce();
    }
  });

  it("refuses a known XML destination before starting any host command", async () => {
    const output_path = join(root, "old.xml");
    writeFileSync(output_path, "existing");
    const result = await getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path, overwrite: false });
    expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
    expect(mockedSendCommand).not.toHaveBeenCalled();
  });

  it("returns a committed_unverified receipt when Premiere writes XML and a translation report but remains modal-blocked", async () => {
    const outputPath = join(root, "podcast.xml");
    writeFileSync(outputPath, "existing");
    const reportPath = join(root, "FCP Translation Results 2026-10-03-18-30.txt");
    mockedSendCommand.mockImplementationOnce(async () => {
      writeFileSync(outputPath, "<xmeml>large project</xmeml>");
      writeFileSync(reportPath, "Sequence: Podcast\nVideo Track: 2\nClip: Interview\nEffect: Ultra Key\nAudio Track: 1\nEffect: {audio-guid}\n");
      return await new Promise<never>(() => {});
    });

    const result = await getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path: outputPath });

    expect(result).toMatchObject({ success: true, data: {
      outcome: "committed_unverified",
      xmlWritten: true,
      replacedExisting: true,
      xmlSizeBytes: 28,
      translationReportPath: reportPath,
      untranslatedEffects: [
        { kind: "effect", sequence: "Podcast", track: "Video Track: 2", effect: "Ultra Key", effectIsGuid: false, clip: "Interview" },
        { kind: "effect", sequence: "Podcast", track: "Audio Track: 1", effect: "{audio-guid}", effectIsGuid: false, clip: null },
      ],
      issueCount: 2,
      parsedIssueCount: 2,
      hostBlockedByModal: true,
    } });
    expect((result as any).data.message).toContain("Dismiss the dialog in Premiere");
    expect(mockedSendCommand).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ timeoutMs: 60 * 60_000 }));
  });

  it("parses only the first bounded report lines", () => {
    const report = parseFcpTranslationReport("Sequence: S\nTrack: V1\nEffect: One\nEffect: Two\nEffect: Three", 4);
    expect(report.lines).toHaveLength(4);
    expect(report.issues.map((issue) => issue.effect)).toEqual(["One", "Two"]);
  });

  it("parses transition substitutions from a real 25.2.3 report", () => {
    const report = parseFcpTranslationReport("\uFEFFTranslation issue:\n\tSequence <3 part series Copy> at 00:00:01:22, audio track 5: Transition <Custom Fade> not translated, Cross Fade ( 0db) used instead.\nTranslation issue:\n\tSynthetic Item (Black Video) not translated, Slug used as a placeholder.\n");
    expect(report.issueCount).toBe(2);
    expect(report.parsedIssueCount).toBe(2);
    expect(report.issues[0]).toMatchObject({ kind: "transition", sequence: "3 part series Copy", timecode: "00:00:01:22", trackType: "audio", trackNumber: 5, transition: "Custom Fade", substitute: "Cross Fade ( 0db)" });
  });

  it("parses Premiere Translation Report issue lines including a UTF-8 BOM and GUID effects", () => {
    const report = parseFcpTranslationReport("\uFEFFTranslation issue:\n\tSequence <Nested Sequence 01> at , video track 3: Effect <Transform> on Clip <mark-1l4raqpva> not translated.\nTranslation issue:\n\tSequence <Podcast Base Copy> at 00:12:34:05, audio track 1: Effect <4f327230-f04c-4c34-9ea5-a998b4459221> on Clip <riverside_mark_raw-audio.wav> not translated.\n");
    expect(report.issues).toEqual([
      { kind: "effect", sequence: "Nested Sequence 01", timecode: "", trackType: "video", trackNumber: 3, track: "video track 3", effect: "Transform", effectIsGuid: false, clip: "mark-1l4raqpva" },
      { kind: "effect", sequence: "Podcast Base Copy", timecode: "00:12:34:05", trackType: "audio", trackNumber: 1, track: "audio track 1", effect: "4f327230-f04c-4c34-9ea5-a998b4459221", effectIsGuid: true, clip: "riverside_mark_raw-audio.wav" },
    ]);
    expect(report.totalIssueLines).toBe(2);
    expect(report.issueCount).toBe(2);
    expect(report.parsedIssueCount).toBe(2);
    expect(report.issuesTruncated).toBe(false);
    expect(report.lines[0]).toBe("Translation issue:");
  });

  it("retains synthetic items and every unknown Translation issue entry", () => {
    const report = parseFcpTranslationReport([
      "Translation issue:",
      "\tSynthetic Item (Black Video) not translated, Slug used as a placeholder.",
      "Translation issue:",
      "\tAn unfamiliar Premiere issue shape.",
      "Translation issue:",
      "\tSequence <S> at , audio track 2: Effect <Limiter> on Clip <voice.wav> not translated.",
    ].join("\n"));
    expect(report.issues).toEqual([
      { kind: "synthetic_item", item: "Black Video", detail: "Slug used as a placeholder" },
      { kind: "unparsed", line: "An unfamiliar Premiere issue shape." },
      { kind: "effect", sequence: "S", timecode: "", trackType: "audio", trackNumber: 2, track: "audio track 2", effect: "Limiter", effectIsGuid: false, clip: "voice.wav" },
    ]);
    expect(report.issueCount).toBe(3);
    expect(report.parsedIssueCount).toBe(2);
    expect(report.issuesTruncated).toBe(false);
  });

  it("attaches a fresh Translation Report to a normal successful export", async () => {
    const outputPath = join(root, "normal-return.xml");
    const reportPath = join(root, "FCP Translation Results normal.txt");
    mockedSendCommand.mockImplementationOnce(async () => {
      writeFileSync(outputPath, "<xmeml />");
      writeFileSync(reportPath, "Translation issue:\n\tSynthetic Item (Black Video) not translated, Slug used as a placeholder.\n");
      return { success: true, data: { exported: true, verified: true, outputPath, format: "FCP XML" } };
    });
    const result = await getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path: outputPath });
    expect(result).toMatchObject({ success: true, data: {
      exported: true, verified: true, translationReportPath: reportPath,
      issueCount: 1, parsedIssueCount: 1, hostBlockedByModal: false,
      untranslatedEffects: [{ kind: "synthetic_item", item: "Black Video", detail: "Slug used as a placeholder" }],
      warning: expect.stringContaining("1 item(s)"),
    } });
  });

  it("accepts a report whose mtime is slightly earlier than the export start (coarse Windows file times)", async () => {
    const outputPath = join(root, "coarse-clock.xml");
    const reportPath = join(root, "FCP Translation Results coarse.txt");
    mockedSendCommand.mockImplementationOnce(async () => {
      writeFileSync(outputPath, "<xmeml />");
      writeFileSync(reportPath, "Translation issue:\n\tSynthetic Item (Black Video) not translated, Slug used as a placeholder.\n");
      const earlier = new Date(Date.now() - 50);
      utimesSync(reportPath, earlier, earlier);
      return { success: true, data: { exported: true, verified: true, outputPath, format: "FCP XML" } };
    });
    const result = await getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path: outputPath });
    expect(result).toMatchObject({ success: true, data: { translationReportPath: reportPath, issueCount: 1 } });
  });

  it("bounds issue details and reports the total number of issue lines", () => {
    const contents = Array.from({ length: 105 }, (_, index) => `Effect: Plugin ${index}`).join("\n");
    const report = parseFcpTranslationReport(contents);
    expect(report.issues).toHaveLength(100);
    expect(report.totalIssueLines).toBe(105);
    expect(report.issuesTruncated).toBe(true);
  });

  it("waits for a growing XML output to stabilize before returning its size", async () => {
    const outputPath = join(root, "growing-output.xml");
    const reportPath = join(root, "FCP Translation Results growing.txt");
    mockedSendCommand.mockImplementationOnce(async () => {
      writeFileSync(outputPath, "one");
      writeFileSync(reportPath, "Effect: Example\n");
      setTimeout(() => writeFileSync(outputPath, "growing"), 350);
      setTimeout(() => writeFileSync(outputPath, "final-size"), 650);
      return await new Promise<never>(() => {});
    });
    const result = await getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path: outputPath });
    expect(result).toMatchObject({ success: true, data: { outcome: "committed_unverified", xmlSizeBytes: 10, translationReportIssueLines: 1 } });
  });

  it("reports a newly written XML as committed_unverified when the bridge later times out", async () => {
    const outputPath = join(root, "written-before-timeout.xml");
    mockedSendCommand.mockImplementationOnce(async () => {
      writeFileSync(outputPath, "<xmeml />");
      return { success: false, error: "host timeout" };
    });
    const result = await getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path: outputPath, timeout_minutes: 1 });
    expect(result).toMatchObject({ success: true, data: { outcome: "committed_unverified", xmlWritten: true, xmlSizeBytes: 9, replacedExisting: false, hostBlockedByModal: false } });
  });

  it("preserves explicit Premiere export failures even when a partial output file changed", async () => {
    const xmlPath = join(root, "rejected.xml");
    writeFileSync(xmlPath, "old");
    mockedSendCommand.mockImplementationOnce(async () => {
      writeFileSync(xmlPath, "partial xml");
      return { success: false, error: "Premiere rejected the XML export." };
    });
    const xmlFailure = await getExportTools(bridgeOptions).export_as_fcp_xml.handler({ output_path: xmlPath });
    expect(xmlFailure).toEqual({ success: false, error: "Premiere rejected the XML export." });

    const omfPath = join(root, "rejected.omf");
    mockedSendCommand.mockImplementationOnce(async () => {
      writeFileSync(omfPath, "partial omf");
      return { success: false, error: "Premiere rejected the OMF export." };
    });
    const omfFailure = await getExportTools(bridgeOptions).export_omf.handler({ output_path: omfPath });
    expect(omfFailure).toEqual({ success: false, error: "Premiere rejected the OMF export." });
  });

  it("uses the requested long timeout on OMF and EDL host readback tools", async () => {
    const tools = getExportTools(bridgeOptions);
    await tools.export_omf.handler({ output_path: join(root, "mix.omf"), timeout_minutes: 42 } as never);
    expect(mockedSendCommand).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ timeoutMs: 42 * 60_000 }));
    const edl = getEditorRequestTools(bridgeOptions).export_sequence_edl;
    expect(edl.parameters.properties).toHaveProperty("timeout_minutes");
  });
});
