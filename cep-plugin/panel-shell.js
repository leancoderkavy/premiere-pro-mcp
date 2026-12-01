/* MCP for Adobe Premiere Pro - visible panel shell.
 *
 * Owns the bridge shortcut, the opt-in for the experimental agent chat, and the
 * feature tour. The chat scripts are not loaded, and no AI command-line tool is
 * looked up or started, until the user turns the chat on. */
(function () {
  "use strict";

  if (typeof IS_HEADLESS_ENGINE !== "undefined" && IS_HEADLESS_ENGINE) return;

  var CHAT_KEY = "mcp_agent_chat_enabled";
  var TOUR_KEY = "mcp_panel_tour_seen";
  var TOUR_VERSION = "agent-chat-1";
  var CHAT_SCRIPTS = ["agent-launcher.cjs", "agent-host.cjs", "chat-ui.js"];

  function $(id) { return document.getElementById(id); }

  // Storage can be unavailable. Chat then stays off and the tour can show again.
  function readSetting(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function writeSetting(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      return true;
    } catch (e) { return false; }
  }

  // ---- Bridge shortcut (visible on every tab) ----
  function bridgeChanged() {
    var running = !!bridgeRunning;
    var button = $("quickBridge");
    button.textContent = running ? "Stop" : "Start";
    button.setAttribute("aria-label", running ? "Stop the Premiere bridge" : "Start the Premiere bridge");
  }

  // ---- Tabs (chat-ui.js takes these over once chat is loaded) ----
  function showSettings() {
    if (window.MCPAgentHost) { $("settingsTab").click(); return; }
    $("chatView").hidden = true;
    $("settingsView").hidden = false;
  }

  // ---- Agent chat opt-in ----
  function chatEnabled() { return readSetting(CHAT_KEY) === "1"; }

  function setChatVisible(visible) {
    var items = document.querySelectorAll("[data-chat-only]");
    for (var i = 0; i < items.length; i++) items[i].hidden = !visible;
  }

  function loadChat(index) {
    if (index >= CHAT_SCRIPTS.length) {
      setChatVisible(true);
      $("chatTab").click();
      return;
    }
    var script = document.createElement("script");
    script.src = CHAT_SCRIPTS[index];
    script.onload = function () { loadChat(index + 1); };
    script.onerror = function () {
      writeSetting(CHAT_KEY, null);
      $("chatToggle").checked = false;
      $("chatToggleStatus").textContent = "The chat could not be loaded, so it was turned off. Reinstall the connector to try again.";
    };
    document.body.appendChild(script);
  }

  function changeChat() {
    var wanted = $("chatToggle").checked;
    if (!writeSetting(CHAT_KEY, wanted ? "1" : null)) {
      $("chatToggle").checked = !wanted;
      $("chatToggleStatus").textContent = "This setting could not be saved, so nothing changed.";
      return;
    }
    $("chatToggleStatus").textContent = "";
    if (wanted) {
      loadChat(0);
      return;
    }
    // Stop any reply, then reload so none of the chat code stays in memory.
    if (window.MCPAgentHost) window.MCPAgentHost.shutdown();
    window.location.reload();
  }

  // ---- Feature tour ----
  var STEPS = [
    { target: "quickBridge", title: "Start and stop the bridge",
      text: "This button is on every tab. After you select Stop, the bridge stays stopped, even if the panel reloads, until you select Start." },
    { target: "bridgeSection", title: "Connection details",
      text: "Settings shows whether the connector, project and sequence are ready, plus the bridge folder, activity log and updates. Select Recheck to refresh the checks." },
    { target: "chatSection", title: "Agent chat (experimental)",
      text: "Off by default. Read what it can do here first. If you turn it on, start by asking it to describe the active sequence." },
  ];
  var tour = { index: -1, steps: [], returnFocus: null };

  function clearHighlight() {
    var marked = document.querySelectorAll(".tour-target");
    for (var i = 0; i < marked.length; i++) marked[i].classList.remove("tour-target");
  }

  function renderTour() {
    clearHighlight();
    var step = tour.steps[tour.index];
    var target = $(step.target);
    target.classList.add("tour-target");
    if (target.scrollIntoView) target.scrollIntoView({ block: "nearest" });
    $("tourTitle").textContent = step.title;
    $("tourText").textContent = step.text;
    $("tourProgress").textContent = "Step " + (tour.index + 1) + " of " + tour.steps.length;
    $("tourBack").disabled = tour.index === 0;
    $("tourNext").textContent = tour.index === tour.steps.length - 1 ? "Done" : "Next";
    $("tourNext").focus();
  }

  function startTour() {
    showSettings();
    // Skip a step whose control is missing instead of pointing at nothing.
    tour.steps = STEPS.filter(function (step) { return !!$(step.target); });
    if (!tour.steps.length) return;
    tour.returnFocus = document.activeElement;
    tour.index = 0;
    $("tour").hidden = false;
    renderTour();
  }

  function endTour() {
    if (tour.index < 0) return;
    tour.index = -1;
    clearHighlight();
    $("tour").hidden = true;
    writeSetting(TOUR_KEY, TOUR_VERSION);
    var back = tour.returnFocus;
    tour.returnFocus = null;
    if (back && back.focus) back.focus();
  }

  function moveTour(delta) {
    if (tour.index < 0) return;
    if (tour.index + delta >= tour.steps.length) { endTour(); return; }
    tour.index = Math.max(0, tour.index + delta);
    renderTour();
  }

  // ---- Wiring ----
  $("quickBridge").onclick = function () {
    if (bridgeRunning) stopBridge();
    else startBridge();
    bridgeChanged();
  };
  $("bridgePill").onclick = showSettings;
  $("settingsTab").onclick = showSettings;
  $("chatToggle").checked = chatEnabled();
  $("chatToggle").onchange = changeChat;
  $("tourReplay").onclick = startTour;
  $("tourNext").onclick = function () { moveTour(1); };
  $("tourBack").onclick = function () { moveTour(-1); };
  $("tourSkip").onclick = endTour;
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && tour.index >= 0) {
      event.preventDefault();
      endTour();
    }
  });

  window.MCPPanelShell = { bridgeChanged: bridgeChanged };
  bridgeChanged();
  setChatVisible(false);
  if (chatEnabled()) loadChat(0);
  if (readSetting(TOUR_KEY) !== TOUR_VERSION) {
    setTimeout(function () {
      var dialog = $("actionDialog");
      if (tour.index < 0 && !(dialog && dialog.open)) startTour();
    }, 1000);
  }
})();
