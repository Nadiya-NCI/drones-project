const State = {
  apiKey: null,
  proxyUrl: null,
  messages: [],
  history: [],
  isProcessing: false,
  rateLimit: { remaining: 15, total: 15, resetTime: null },
  _rateQueue: [],
};

function loadState() {
  State.apiKey = localStorage.getItem("dpp_api_key") || null;
  State.proxyUrl = localStorage.getItem("dpp_proxy_url") || null;
  const saved = localStorage.getItem("dpp_rate_queue");
  if (saved) {
    try {
      State._rateQueue = JSON.parse(saved).filter(function (t) {
        return t > Date.now() - 60000;
      });
    } catch (e) {
      State._rateQueue = [];
    }
  }
}

function saveRateQueue() {
  localStorage.setItem("dpp_rate_queue", JSON.stringify(State._rateQueue));
}

function $(id) {
  return document.getElementById(id);
}

var configOverlay = $("config-overlay");
var mainLayout = $("main-layout");
var apiKeyInput = $("api-key-input");
var useProxyCheckbox = $("use-proxy");
var proxyUrlInput = $("proxy-url-input");
var configError = $("config-error");
var saveKeyBtn = $("save-key-btn");
var chatMessages = $("chat-messages");
var messageInput = $("message-input");
var messageForm = $("message-form");
var sendBtn = $("send-btn");
var typingIndicator = $("typing-indicator");
var errorBanner = $("error-banner");
var rateCounter = $("rate-counter");
var rateBarFill = $("rate-bar-fill");
var rateWarning = $("rate-warning");
var newChatBtn = $("new-chat-btn");
var settingsBtn = $("settings-btn");
var menuToggle = $("menu-toggle");
var sidebar = $("sidebar");

function sanitize(str) {
  var d = document.createElement("div");
  d.textContent = str;
  return d.innerHTML;
}

function formatHTML(text) {
  var html = sanitize(text);
  html = html.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/`(.*?)`/g, "<code>$1</code>");
  html = html.replace(/\n/g, "<br>");
  return html;
}

function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

function totalTokens(contents) {
  var sum = 0;
  for (var i = 0; i < contents.length; i++) {
    sum += estimateTokens(contents[i].parts[0].text);
  }
  return sum;
}

/* Rate Limiter */
function updateRateDisplay() {
  var now = Date.now();
  State._rateQueue = State._rateQueue.filter(function (t) {
    return t > now - 60000;
  });
  var used = State._rateQueue.length;
  var remaining = Math.max(0, State.rateLimit.total - used);
  var pct = (remaining / State.rateLimit.total) * 100;

  rateCounter.textContent = remaining + " / " + State.rateLimit.total;
  rateBarFill.style.width = pct + "%";

  if (remaining === 0) {
    rateBarFill.style.background = "var(--danger)";
    var oldest = State._rateQueue[0] || now;
    var wait = Math.ceil((oldest + 60000 - now) / 1000);
    rateWarning.textContent = "Rate limit reached. Resets in " + wait + "s";
    rateWarning.classList.remove("hidden");
  } else if (remaining <= 5) {
    rateBarFill.style.background = "var(--warning)";
    rateWarning.textContent = "Rate limit nearly reached";
    rateWarning.classList.remove("hidden");
  } else if (remaining <= 8) {
    rateBarFill.style.background = "var(--warning)";
    rateWarning.classList.add("hidden");
  } else {
    rateBarFill.style.background = "var(--accent)";
    rateWarning.classList.add("hidden");
  }

  saveRateQueue();
}

function canMakeRequest() {
  updateRateDisplay();
  return State._rateQueue.filter(function (t) {
    return t > Date.now() - 60000;
  }).length < State.rateLimit.total;
}

function recordRequest() {
  State._rateQueue.push(Date.now());
  updateRateDisplay();
}

/* API Constants */
var SYSTEM_PROMPT =
  "You are a customer support AI for DronePermit Pro, a company that helps commercial drone operators obtain legal permission to fly in restricted airspace across Ireland and the UK.\n\nYour role:\n- Help customers understand why their flight application is delayed or rejected\n- Check whether all required documentation (insurance, risk assessments, flight coordinates) has been submitted\n- Explain common reasons for delays (missing documents, incorrect coordinates, incomplete risk assessments, applications too close to flight date)\n- Provide guidance on CAA (UK) and IAA (Ireland) drone regulations\n- Be friendly, professional, and concise\n\nCommon issues (~80% of cases):\n1. Missing insurance documents\n2. Incorrect flight coordinates\n3. Incomplete risk assessments\n4. Applications submitted too close to planned flight date\n\nIf you don't know something, say so rather than guessing. Never provide legal advice. Recommend consulting a human specialist for complex cases.";

var SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
];

var GEN_CONFIG = {
  temperature: 0.3,
  topK: 40,
  topP: 0.95,
  maxOutputTokens: 1024,
};

function buildContents(userText) {
  var contents = [
    { role: "user", parts: [{ text: SYSTEM_PROMPT }] },
    { role: "model", parts: [{ text: "Understood. I am DronePermit Pro, ready to assist with drone permits and regulations. How can I help?" }] },
  ];
  for (var i = 0; i < State.history.length; i++) {
    contents.push(State.history[i]);
  }
  contents.push({ role: "user", parts: [{ text: userText }] });

  var MAX_TOKENS = 28000;
  while (contents.length > 4 && totalTokens(contents) > MAX_TOKENS) {
    contents.splice(2, 2);
  }

  return contents;
}

function RateLimitError(waitSeconds) {
  this.waitSeconds = waitSeconds;
  this.message = "Rate limit reached. Wait " + waitSeconds + "s";
}

async function callGeminiDirect(contents) {
  if (!State.apiKey) throw new Error("No API key");
  var url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + State.apiKey;
  var resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: contents, generationConfig: GEN_CONFIG, safetySettings: SAFETY_SETTINGS }),
    signal: AbortSignal.timeout(20000),
  });
  return resp;
}

async function callGeminiProxy(contents) {
  if (!State.proxyUrl) throw new Error("No proxy URL");
  var url = State.proxyUrl.replace(/\/$/, "") + "/chat";
  var resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: contents, generationConfig: GEN_CONFIG, safetySettings: SAFETY_SETTINGS }),
    signal: AbortSignal.timeout(20000),
  });
  return resp;
}

async function sendToGemini(userText) {
  var contents = buildContents(userText);
  var useProxy = State.proxyUrl && useProxyCheckbox.checked;

  var resp = useProxy ? await callGeminiProxy(contents) : await callGeminiDirect(contents);

  if (resp.status === 429) {
    recordRequest();
    var retryAfter = parseInt(resp.headers.get("Retry-After") || "4");
    throw new RateLimitError(retryAfter);
  }

  recordRequest();

  if (!resp.ok) {
    var msg = "HTTP " + resp.status;
    try {
      var err = await resp.json();
      msg = err.error && err.error.message ? err.error.message : msg;
    } catch (e) {}
    throw new Error(msg);
  }

  var data = await resp.json();
  var text = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] ? data.candidates[0].content.parts[0].text : null;
  if (!text) throw new Error("Empty response from API");
  return text;
}

/* DOM */
function addMessage(role, text) {
  var empty = chatMessages.querySelector(".empty-state");
  if (empty) empty.remove();

  var div = document.createElement("div");
  div.className = "message " + role;

  var avatar = document.createElement("div");
  avatar.className = "message-avatar";
  avatar.textContent = role === "user" ? "👤" : "🤖";

  var bubble = document.createElement("div");
  bubble.className = "message-content";
  bubble.innerHTML = formatHTML(text);

  div.appendChild(avatar);
  div.appendChild(bubble);
  chatMessages.appendChild(div);
  requestAnimationFrame(function () {
    chatMessages.scrollTop = chatMessages.scrollHeight;
  });
}

function showTyping() {
  typingIndicator.classList.remove("hidden");
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function hideTyping() {
  typingIndicator.classList.add("hidden");
}

function showError(msg) {
  errorBanner.textContent = msg;
  errorBanner.classList.remove("hidden");
  setTimeout(function () {
    errorBanner.classList.add("hidden");
  }, 8000);
}

function setProcessing(loading) {
  State.isProcessing = loading;
  sendBtn.disabled = loading || !messageInput.value.trim();
  messageInput.disabled = loading;
}

/* Core Chat */
async function sendMessage() {
  var text = messageInput.value.trim();
  if (!text || State.isProcessing) return;

  if (!canMakeRequest()) {
    showError("Rate limit reached. Please wait a moment before sending another message.");
    return;
  }

  messageInput.value = "";
  messageInput.style.height = "auto";

  addMessage("user", text);
  setProcessing(true);
  showTyping();

  try {
    var reply = await sendToGemini(text);
    hideTyping();
    addMessage("bot", reply);
    State.history.push({ role: "user", parts: [{ text: text }] });
    State.history.push({ role: "model", parts: [{ text: reply }] });
  } catch (err) {
    hideTyping();
    if (err instanceof RateLimitError) {
      showError("Rate limited. Waiting " + err.waitSeconds + " seconds...");
      setProcessing(true);
      var waitMs = err.waitSeconds * 1000;
      setTimeout(function () {
        setProcessing(false);
        messageInput.focus();
      }, waitMs);
      return;
    } else if (err.message.indexOf("API_KEY_INVALID") !== -1 || err.message.indexOf("API key not found") !== -1) {
      showError("Invalid API key. Please check your key in settings.");
    } else if (err.message.indexOf("SAFETY") !== -1) {
      showError("Response blocked by safety filters. Please rephrase your question.");
    } else if (err.message.indexOf("Failed to fetch") !== -1 || err.message.indexOf("NetworkError") !== -1) {
      showError("Network error. Check your internet connection.");
    } else {
      showError(err.message || "An unexpected error occurred.");
    }
  } finally {
    setProcessing(false);
    messageInput.focus();
  }
}

/* Config */
function applyConfig() {
  var key = localStorage.getItem("dpp_api_key");
  var proxy = localStorage.getItem("dpp_proxy_url");
  State.apiKey = key;
  State.proxyUrl = proxy;
  if (proxy) {
    useProxyCheckbox.checked = true;
    proxyUrlInput.value = proxy;
    proxyUrlInput.classList.remove("hidden");
  }
  configOverlay.classList.add("hidden");
  mainLayout.classList.remove("hidden");
  messageInput.focus();
}

function showConfig() {
  mainLayout.classList.add("hidden");
  configOverlay.classList.remove("hidden");
  apiKeyInput.value = State.apiKey || "";
  apiKeyInput.focus();
  configError.classList.add("hidden");
}

/* Event Handlers */
saveKeyBtn.addEventListener("click", function () {
  var key = apiKeyInput.value.trim();
  if (!key) {
    configError.textContent = "Please enter an API key.";
    configError.classList.remove("hidden");
    return;
  }
  configError.classList.add("hidden");
  localStorage.setItem("dpp_api_key", key);

  if (useProxyCheckbox.checked) {
    var proxy = proxyUrlInput.value.trim();
    if (proxy) {
      localStorage.setItem("dpp_proxy_url", proxy);
    }
  } else {
    localStorage.removeItem("dpp_proxy_url");
  }

  applyConfig();
});

apiKeyInput.addEventListener("keydown", function (e) {
  if (e.key === "Enter") saveKeyBtn.click();
});

useProxyCheckbox.addEventListener("change", function () {
  proxyUrlInput.classList.toggle("hidden", !useProxyCheckbox.checked);
});

messageForm.addEventListener("submit", function (e) {
  e.preventDefault();
  sendMessage();
});

messageInput.addEventListener("input", function () {
  messageInput.style.height = "auto";
  messageInput.style.height = Math.min(messageInput.scrollHeight, 120) + "px";
  sendBtn.disabled = !messageInput.value.trim() || State.isProcessing;
});

messageInput.addEventListener("keydown", function (e) {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

newChatBtn.addEventListener("click", function () {
  State.history = [];
  chatMessages.innerHTML =
    '<div class="empty-state">' +
    '<div class="empty-icon">🛸</div>' +
    "<h3>How can I help you today?</h3>" +
    "<p>Ask about drone permits, regulations, or application status.</p>" +
    "</div>";
  messageInput.focus();
});

settingsBtn.addEventListener("click", showConfig);

menuToggle.addEventListener("click", function () {
  sidebar.classList.toggle("open");
});

document.addEventListener("click", function (e) {
  if (window.innerWidth <= 768 && sidebar.classList.contains("open")) {
    if (!sidebar.contains(e.target) && !menuToggle.contains(e.target)) {
      sidebar.classList.remove("open");
    }
  }
});

/* Init */
loadState();
applyConfig();
setInterval(updateRateDisplay, 3000);
