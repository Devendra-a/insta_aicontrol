// InstaAI Growth Manager Background Service Worker

// Initialize default settings on install
chrome.runtime.onInstalled.addListener(async () => {
  const defaults = {
    geminiApiKey: '',
    niche: 'General Growth & Engagement',
    autoPilot: false,
    replyDelay: 15, // in minutes between autopilot checks
    dailyLimit: 30, // max replies per day
    repliesToday: 0,
    lastResetDate: new Date().toDateString(),
    pendingReplies: [], // queued for review
    logs: [
      {
        timestamp: new Date().toISOString(),
        type: 'info',
        message: 'InstaAI Growth Manager extension installed successfully.'
      }
    ]
  };
  
  const existing = await chrome.storage.local.get(Object.keys(defaults));
  const toSet = {};
  for (const key in defaults) {
    if (existing[key] === undefined) {
      toSet[key] = defaults[key];
    }
  }
  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
  }
  
  // Set up periodic alarm for autopilot using the saved delay if present
  const { replyDelay } = await chrome.storage.local.get('replyDelay');
  setupAutopilotAlarm(replyDelay || defaults.replyDelay);
});

// Re-create the alarm on browser startup (alarms can be lost across restarts)
chrome.runtime.onStartup.addListener(async () => {
  const { replyDelay } = await chrome.storage.local.get('replyDelay');
  setupAutopilotAlarm(replyDelay || 15);
});

// Setup alarm helper
function setupAutopilotAlarm(delayMinutes) {
  chrome.alarms.clear('autopilotCheck', () => {
    chrome.alarms.create('autopilotCheck', { periodInMinutes: Number(delayMinutes) || 15 });
  });
}

// Alarm listener
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'autopilotCheck') {
    const settings = await chrome.storage.local.get(['autoPilot', 'geminiApiKey', 'repliesToday', 'dailyLimit', 'lastResetDate']);
    
    if (!settings.autoPilot) return;
    if (!settings.geminiApiKey) {
      await logAction('error', 'Autopilot skipped: Gemini API Key is not configured.');
      return;
    }
    
    // Daily limits reset check
    const todayStr = new Date().toDateString();
    let repliesToday = settings.repliesToday;
    if (settings.lastResetDate !== todayStr) {
      repliesToday = 0;
      await chrome.storage.local.set({ repliesToday: 0, lastResetDate: todayStr });
    }
    
    if (repliesToday >= settings.dailyLimit) {
      await logAction('warning', `Autopilot paused: Daily reply limit (${settings.dailyLimit}) reached.`);
      return;
    }
    
    // Request an active instagram tab to fetch and process comments
    const tabs = await chrome.tabs.query({ url: '*://*.instagram.com/*' });
    if (tabs.length === 0) {
      // No active instagram tabs open to use for cookies/fetching
      return;
    }
    
    // Trigger comment check in one of the open instagram tabs
    // We send message to content script to check comments and report back
    const targetTab = tabs[0];
    chrome.tabs.sendMessage(targetTab.id, { action: 'TRIGGER_AUTOPILOT_CHECK' })
      .catch(err => console.error('Failed to trigger autopilot check on tab:', err));
  }
});

// Helper to log actions
async function logAction(type, message) {
  const data = await chrome.storage.local.get('logs');
  const logs = data.logs || [];
  logs.unshift({
    timestamp: new Date().toISOString(),
    type, // 'info', 'success', 'warning', 'error'
    message
  });
  // Keep last 150 logs
  if (logs.length > 150) {
    logs.length = 150;
  }
  await chrome.storage.local.set({ logs });
  // Notify any open dashboard UI (may reject if none is listening)
  chrome.runtime.sendMessage({ action: 'LOGS_UPDATED', logs }).catch(() => {});
}

// Call Gemini API
async function callGemini(prompt, systemInstruction = '') {
  const { geminiApiKey } = await chrome.storage.local.get('geminiApiKey');
  if (!geminiApiKey) {
    throw new Error('Gemini API Key is missing. Set it in the extension settings.');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`;
  
  const payload = {
    contents: [
      {
        parts: [
          { text: prompt }
        ]
      }
    ]
  };

  if (systemInstruction) {
    payload.systemInstruction = {
      parts: [
        { text: systemInstruction }
      ]
    };
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const errorMsg = errorData.error?.message || `HTTP ${response.status}`;
    throw new Error(`Gemini API Error: ${errorMsg}`);
  }

  const result = await response.json();
  const text = result.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini returned an empty or invalid response structure.');
  }
  return text;
}

// Download post media files (reel videos / photos) to InstaAI/<postCode>_<n>.<ext>
async function downloadMedia(postCode, items) {
  if (!items || items.length === 0) {
    throw new Error('No downloadable media found for this post.');
  }
  const safeCode = String(postCode || 'post').replace(/[^a-zA-Z0-9_-]/g, '');
  for (let i = 0; i < items.length; i++) {
    const ext = items[i].type === 'video' ? 'mp4' : 'jpg';
    const suffix = items.length > 1 ? `_${i + 1}` : '';
    await chrome.downloads.download({
      url: items[i].url,
      filename: `InstaAI/${safeCode}${suffix}.${ext}`
    });
  }
  await logAction('success', `Started download of ${items.length} file(s) from post ${safeCode}.`);
}

// Message Router
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'CALL_GEMINI') {
    callGemini(message.prompt, message.systemInstruction)
      .then(text => sendResponse({ success: true, text }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true; // Keep channel open for async response
  }
  
  if (message.action === 'UPDATE_ALARM') {
    setupAutopilotAlarm(message.delay);
    sendResponse({ success: true });
    return false;
  }
  
  if (message.action === 'DOWNLOAD_MEDIA') {
    downloadMedia(message.postCode, message.items)
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === 'LOG_EVENT') {
    logAction(message.type, message.message)
      .then(() => sendResponse({ success: true }));
    return true;
  }
});
