// InstaAI Growth Manager Content Script

let shadowRootRef = null;
let currentProfile = null;
let recentPosts = [];
let pendingReplies = [];
let logs = [];
let activeTab = 'dashboard';
let currentNiche = 'General Growth & Engagement';
let autoPilotEnabled = false;

// Escape user-provided text before inserting into innerHTML
function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Helper to get cookies
function getCookie(name) {
  const match = document.cookie.match(new RegExp('(^| )' + name + '=([^;]+)'));
  if (match) return match[2];
  return null;
}

// Log message to backend and local array
async function logMessage(type, message) {
  logs.unshift({
    timestamp: new Date().toISOString(),
    type,
    message
  });
  if (logs.length > 50) logs.length = 50;
  
  try {
    await chrome.runtime.sendMessage({ action: 'LOG_EVENT', type, message });
  } catch (err) {
    // Background worker not listening or popup closed
  }
  
  updateLogsUI();
}

// Fetch Profile Info & Recent Posts
async function fetchInstagramData() {
  const userId = getCookie('ds_user_id');
  if (!userId) {
    await logMessage('error', 'Not logged in to Instagram. Please log in first.');
    showLoginOverlay();
    return false;
  }

  await logMessage('info', 'Connecting to Instagram internal API...');
  
  try {
    // 1. Fetch Profile
    const profileRes = await fetch(`/api/v1/users/${userId}/info/`, {
      headers: { 'x-ig-app-id': '936619743392459' }
    });
    if (!profileRes.ok) throw new Error(`Profile fetch error: HTTP ${profileRes.status}`);
    const profileData = await profileRes.json();
    
    if (profileData && profileData.user) {
      currentProfile = {
        userId,
        username: profileData.user.username,
        fullName: profileData.user.full_name,
        profilePicUrl: profileData.user.profile_pic_url,
        followerCount: profileData.user.follower_count,
        followingCount: profileData.user.following_count,
        postCount: profileData.user.media_count,
        biography: profileData.user.biography
      };
      await logMessage('success', `Logged in as @${currentProfile.username} (${currentProfile.followerCount} followers).`);
    } else {
      throw new Error('User object missing in profile API response.');
    }

    // 2. Fetch Posts
    const feedRes = await fetch(`/api/v1/feed/user/${userId}/`, {
      headers: { 'x-ig-app-id': '936619743392459' }
    });
    if (!feedRes.ok) throw new Error(`Feed fetch error: HTTP ${feedRes.status}`);
    const feedData = await feedRes.json();
    
    if (feedData && feedData.items) {
      recentPosts = feedData.items.slice(0, 10).map(post => {
        // Collect downloadable media (video for reels, best image for photos; every item for carousels)
        const extractMedia = (item) => item.video_versions?.[0]?.url
          ? { type: 'video', url: item.video_versions[0].url }
          : { type: 'photo', url: item.image_versions2?.candidates?.[0]?.url || '' };
        const mediaItems = (post.carousel_media ? post.carousel_media.map(extractMedia) : [extractMedia(post)])
          .filter(m => m.url);
        return {
          mediaItems,
          id: post.id,
          code: post.code,
          timestamp: post.taken_at,
          likes: post.like_count,
          commentsCount: post.comment_count,
          caption: post.caption?.text || '',
          thumbnailUrl: post.image_versions2?.candidates?.[0]?.url || post.carousel_media?.[0]?.image_versions2?.candidates?.[0]?.url || '',
          link: `https://www.instagram.com/p/${post.code}/`
        };
      });
      await logMessage('success', `Successfully retrieved ${recentPosts.length} recent posts for growth analysis.`);
    }

    await chrome.storage.local.set({ currentProfile, recentPosts });
    updateDashboardUI();
    return true;

  } catch (err) {
    await logMessage('error', `Instagram integration failed: ${err.message}`);
    return false;
  }
}

// Scrape comments and generate drafts
async function checkCommentsAndGenerateDrafts() {
  if (!currentProfile || recentPosts.length === 0) {
    const success = await fetchInstagramData();
    if (!success) return;
  }

  await logMessage('info', 'Scanning recent posts for new comments...');
  
  // Retrieve settings (re-read autoPilot so toggles from other tabs/sessions apply)
  const settings = await chrome.storage.local.get(['geminiApiKey', 'niche', 'repliesToday', 'dailyLimit', 'autoPilot']);
  if (!settings.geminiApiKey) {
    await logMessage('warning', 'Gemini API Key is missing. Go to Settings tab to add it.');
    return;
  }
  currentNiche = settings.niche || 'General Growth & Engagement';
  autoPilotEnabled = !!settings.autoPilot;
  const autopilotToggle = shadowRootRef?.querySelector('#autopilot-toggle');
  if (autopilotToggle) autopilotToggle.checked = autoPilotEnabled;

  const newDrafts = [];
  const repliedComments = (await chrome.storage.local.get('repliedComments')).repliedComments || {};

  // Limit post scanning to top 5 posts to reduce API spam
  const postsToScan = recentPosts.slice(0, 5);
  
  for (const post of postsToScan) {
    if (post.commentsCount === 0) continue;

    try {
      const commentsRes = await fetch(`/api/v1/media/${post.id}/comments/`, {
        headers: { 'x-ig-app-id': '936619743392459' }
      });
      if (!commentsRes.ok) continue;
      const commentsData = await commentsRes.json();
      
      if (commentsData && commentsData.comments) {
        const comments = commentsData.comments;
        
        for (const comment of comments) {
          // Skip if already replied to
          if (repliedComments[comment.pk]) continue;
          
          // Skip if comment is by the account owner
          if (comment.user.username === currentProfile.username) continue;
          
          // Check child replies to see if the owner already replied
          let ownerReplied = false;
          if (comment.child_comment_count > 0 && comment.preview_child_comments) {
            ownerReplied = comment.preview_child_comments.some(reply => reply.user.username === currentProfile.username);
          }
          
          if (ownerReplied) {
            // Cache it as replied to avoid scanning again
            repliedComments[comment.pk] = true;
            continue;
          }

          // Build draft info
          newDrafts.push({
            commentId: comment.pk,
            mediaId: post.id,
            postCode: post.code,
            postThumbnail: post.thumbnailUrl,
            postCaption: post.caption,
            commenterUsername: comment.user.username,
            commentText: comment.text,
            commentTime: comment.created_at,
            draftText: 'Generating reply...',
            status: 'pending'
          });
        }
      }
    } catch (err) {
      console.warn(`Failed to scan comments for post ${post.code}:`, err);
    }
  }

  await chrome.storage.local.set({ repliedComments });

  if (newDrafts.length === 0) {
    await logMessage('success', 'No new comments found requiring response.');
    pendingReplies = [];
    updateEngagementUI();
    return;
  }

  await logMessage('info', `Found ${newDrafts.length} new comment(s). Generating AI responses...`);
  pendingReplies = newDrafts;
  updateEngagementUI();

  // Generate Gemini replies for each comment asynchronously
  for (let i = 0; i < pendingReplies.length; i++) {
    const draft = pendingReplies[i];
    
    // Safety limit check
    const refreshedSettings = await chrome.storage.local.get(['repliesToday', 'dailyLimit']);
    if (refreshedSettings.repliesToday >= refreshedSettings.dailyLimit) {
      draft.status = 'limit_exceeded';
      draft.draftText = '[Draft Paused: Daily Limit Reached]';
      updateEngagementUI();
      continue;
    }

    try {
      const systemInstruction = `You are the AI manager of an Instagram account in the "${currentNiche}" niche. Your username is @${currentProfile.username}.
Draft a natural, friendly, and brief reply to a comment on one of your posts.
Guidelines:
- Keep the reply 1-2 sentences max.
- Sound conversational, human, and warm. Avoid corporate or robotic phrasing.
- Mention details from their comment or the post caption if relevant.
- Do not use hashtags. Do not wrap the output in quotes. Return ONLY the raw reply text.`;

      const prompt = `Post Caption Context: "${draft.postCaption}"
Commenter: @${draft.commenterUsername}
Comment: "${draft.commentText}"
Generate the perfect reply:`;

      const response = await chrome.runtime.sendMessage({
        action: 'CALL_GEMINI',
        prompt,
        systemInstruction
      });

      if (response && response.success) {
        draft.draftText = response.text.trim();
        draft.status = 'drafted';
        await logMessage('info', `Draft ready for @${draft.commenterUsername}'s comment.`);
        
        // If Autopilot is enabled, post it automatically after a safety delay
        if (autoPilotEnabled) {
          draft.status = 'posting';
          updateEngagementUI();
          // Add random human-like delay (5-12 seconds)
          const delay = 5000 + Math.random() * 7000;
          await new Promise(resolve => setTimeout(resolve, delay));
          
          await postCommentReply(draft, i);
        }
      } else {
        const errMsg = response?.error || 'No response from background worker. Try reloading the extension.';
        draft.status = 'error';
        draft.draftText = `Error: ${errMsg}`;
        await logMessage('error', `Failed to generate reply for @${draft.commenterUsername}: ${errMsg}`);
      }
    } catch (e) {
      draft.status = 'error';
      draft.draftText = `Error generating reply.`;
      console.error(e);
    }
    updateEngagementUI();
  }
}

// Post a comment reply (via internal Instagram endpoint)
async function postCommentReply(draft, index) {
  await logMessage('info', `Posting reply to @${draft.commenterUsername}...`);
  
  try {
    const csrftoken = getCookie('csrftoken');
    if (!csrftoken) throw new Error('CSRF Token not found. Try refreshing Instagram.');

    const res = await fetch(`/api/v1/web/comments/${draft.mediaId}/add/`, {
      method: 'POST',
      headers: {
        'x-ig-app-id': '936619743392459',
        'x-csrftoken': csrftoken,
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-requested-with': 'XMLHttpRequest'
      },
      // Append username to the text so they get notified & threaded properly
      body: `comment_text=${encodeURIComponent(`@${draft.commenterUsername} ${draft.draftText}`)}&replied_to_comment_id=${draft.commentId}`
    });

    if (!res.ok) {
      throw new Error(`Instagram server returned HTTP ${res.status}`);
    }

    const resData = await res.json();
    if (resData.status !== 'ok') {
      throw new Error(resData.message || 'Unknown Instagram error posting reply');
    }

    draft.status = 'posted';
    await logMessage('success', `Replied to @${draft.commenterUsername}: "${draft.draftText}"`);

    // Increment local limit counters
    const settings = await chrome.storage.local.get('repliesToday');
    const newCount = (settings.repliesToday || 0) + 1;
    await chrome.storage.local.set({ repliesToday: newCount });
    
    // Save to replied list
    const repliedData = await chrome.storage.local.get('repliedComments');
    const repliedComments = repliedData.repliedComments || {};
    repliedComments[draft.commentId] = true;
    await chrome.storage.local.set({ repliedComments });

    // Remove from pending list after a delay (match by comment id, not index)
    setTimeout(() => {
      pendingReplies = pendingReplies.filter(d => d.commentId !== draft.commentId);
      updateEngagementUI();
    }, 2000);

  } catch (err) {
    draft.status = 'error';
    draft.draftText = `Failed to post. Click to retry.`;
    await logMessage('error', `Failed to post reply to @${draft.commenterUsername}: ${err.message}`);
    updateEngagementUI();
  }
}

// Generate Growth Analysis dynamically
async function generateGrowthAnalysis() {
  if (!currentProfile || recentPosts.length === 0) {
    await logMessage('warning', 'Fetch profile stats first to analyze growth.');
    return;
  }

  const analysisContainer = shadowRootRef.querySelector('#growth-analysis-result');
  analysisContainer.innerHTML = `
    <div class="ai-loading">
      <div class="spinner"></div>
      <p>Analyzing account metrics and drafting growth strategy...</p>
    </div>
  `;

  try {
    const settings = await chrome.storage.local.get(['geminiApiKey', 'niche']);
    if (!settings.geminiApiKey) {
      analysisContainer.innerHTML = `<p class="error-msg">Gemini API Key missing. Configure in Settings.</p>`;
      return;
    }

    const postsText = recentPosts.map(p => `Post link: ${p.link}, Caption: "${p.caption.substring(0, 60)}...", Likes: ${p.likes}, Comments: ${p.commentsCount}`).join('\n');

    const prompt = `Account Stats:
Username: @${currentProfile.username}
Niche: ${settings.niche || 'General'}
Followers: ${currentProfile.followerCount}
Following: ${currentProfile.followingCount}
Total Posts Analyzed: ${recentPosts.length}

Recent Posts Detail:
${postsText}

Please perform a structured growth audit.`;

    const systemInstruction = `You are a premium AI Instagram Growth Coach. Analyze the account stats and recent posts data.
Provide a structured, sleek dashboard report in Markdown formatting.
Sections to cover:
1. **Engagement Rate Analysis**: Compute average engagement rate (Average of [(Likes + Comments) / Followers] * 100). Rate it.
2. **Best Performing Formats**: Explain which posts succeeded and why.
3. **Growth Strategy**: 3 specific, action-oriented content recommendations for their niche to grow followers.
Keep it concise, highly strategic, and visually clean (use bullet points and bold highlights).`;

    const response = await chrome.runtime.sendMessage({
      action: 'CALL_GEMINI',
      prompt,
      systemInstruction
    });

    if (response && response.success) {
      // Basic markdown parsing to HTML helper
      analysisContainer.innerHTML = parseMarkdownToHTML(response.text);
      await logMessage('success', 'AI Growth Report generated successfully.');
    } else {
      const errMsg = response?.error || 'No response from background worker.';
      analysisContainer.innerHTML = `<p class="error-msg">Error: ${escapeHTML(errMsg)}</p>`;
      await logMessage('error', `Failed to generate growth analysis: ${errMsg}`);
    }
  } catch (err) {
    analysisContainer.innerHTML = `<p class="error-msg">An unexpected error occurred.</p>`;
    console.error(err);
  }
}

// Generate Post Planner Content
async function generatePlannedContent(topicInput) {
  const settings = await chrome.storage.local.get(['niche', 'geminiApiKey']);
  if (!settings.geminiApiKey) {
    alert('Gemini API Key is missing. Enter it in Settings first.');
    return;
  }

  const resultContainer = shadowRootRef.querySelector('#planner-results');
  resultContainer.innerHTML = `
    <div class="ai-loading">
      <div class="spinner"></div>
      <p>Drafting viral post ideas with Gemini...</p>
    </div>
  `;

  try {
    const prompt = topicInput 
      ? `Generate 3 viral post outlines/scripts about this specific topic: "${topicInput}"`
      : `Generate 3 fresh, trending post concepts/scripts tailored specifically to our niche: "${settings.niche || 'General Growth'}"`;

    const systemInstruction = `You are a viral Instagram strategist.
Generate 3 creative post ideas. Format the response strictly using Markdown.
For each post, structure as:
### [Post Title]
- **Hook (0-3s)**: High retention video hook
- **Body Outline**: The core value proposition
- **CTA**: Actions to drive comments/shares
- **Caption Draft**: Catchy caption with 5 hashtags
Separate posts with a divider line (---). Keep the copy highly engaging and formatted for easy reading.`;

    const response = await chrome.runtime.sendMessage({
      action: 'CALL_GEMINI',
      prompt,
      systemInstruction
    });

    if (response && response.success) {
      resultContainer.innerHTML = parseMarkdownToHTML(response.text);
      await logMessage('success', 'Generated 3 new viral post layouts.');
    } else {
      resultContainer.innerHTML = `<p class="error-msg">Error generating content: ${escapeHTML(response?.error || 'No response from background worker.')}</p>`;
    }
  } catch (err) {
    resultContainer.innerHTML = `<p class="error-msg">Failed to contact AI script writer.</p>`;
  }
}

// Basic Markdown parser helper
function parseMarkdownToHTML(md) {
  let html = md;
  // Replace Headings
  html = html.replace(/^### (.*$)/gim, '<h3>$1</h3>');
  html = html.replace(/^## (.*$)/gim, '<h2>$1</h2>');
  html = html.replace(/^# (.*$)/gim, '<h1>$1</h1>');
  
  // Replace Bold
  html = html.replace(/\*\*(.*?)\*\*/gim, '<strong>$1</strong>');
  
  // Replace Lists
  html = html.replace(/^\- (.*$)/gim, '<li>$1</li>');
  html = html.replace(/(<li>.*<\/li>)/sim, '<ul>$1</ul>');
  
  // Replace Linebreaks
  html = html.split('\n').map(line => {
    if (line.trim() === '---') return '<hr />';
    if (!line.trim()) return '';
    if (line.startsWith('<h') || line.startsWith('<ul') || line.startsWith('<li') || line.startsWith('<hr')) return line;
    return `<p>${line}</p>`;
  }).join('');
  
  return html;
}

// Injected Floating Widget Creation
function injectAIWidget() {
  if (document.getElementById('insta-ai-root')) return;

  const rootContainer = document.createElement('div');
  rootContainer.id = 'insta-ai-root';
  document.body.appendChild(rootContainer);

  const shadow = rootContainer.attachShadow({ mode: 'open' });
  shadowRootRef = shadow;

  // Add styles
  const styleLink = document.createElement('link');
  styleLink.rel = 'stylesheet';
  styleLink.href = chrome.runtime.getURL('dashboard.css');
  shadow.appendChild(styleLink);

  // Injected Panel Structure
  const widgetContainer = document.createElement('div');
  widgetContainer.id = 'insta-ai-container';
  widgetContainer.innerHTML = `
    <!-- Floating Expand Button -->
    <div id="insta-ai-toggle" class="floating-btn pulse">
      <div class="btn-inner">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2ZM12.75 6C13.1642 6 13.5 6.33579 13.5 6.75V11.25H18C18.4142 11.25 18.75 11.5858 18.75 12C18.75 12.4142 18.4142 12.75 18 12.75H13.5V17.25C13.5 17.6642 13.1642 18 12.75 18H11.25C10.8358 18 10.5 17.6642 10.5 17.25V12.75H6C5.58579 12.75 5.25 12.4142 5.25 12C5.25 11.5858 5.58579 11.25 6 11.25H10.5V6.75C10.5 6.33579 10.8358 6 11.25 6H12.75Z" fill="url(#grad1)"/>
          <defs>
            <linearGradient id="grad1" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="#f9ce34"/>
              <stop offset="50%" stop-color="#ee2a7b"/>
              <stop offset="100%" stop-color="#6228d7"/>
            </linearGradient>
          </defs>
        </svg>
        <span>InstaAI</span>
      </div>
    </div>

    <!-- Drawer Panel -->
    <div id="insta-ai-drawer" class="drawer-panel closed">
      <div class="drawer-header">
        <div class="app-logo">
          <div class="icon-orb">AI</div>
          <div class="logo-title">
            <h3>InstaAI</h3>
            <span class="sub-status">Agent Dashboard</span>
          </div>
        </div>
        <button id="drawer-close" class="close-btn">&times;</button>
      </div>

      <!-- User Info Strip -->
      <div id="profile-strip" class="profile-strip-loading">
        <div class="loading-shimmer"></div>
      </div>

      <!-- Tab Navigation -->
      <div class="tab-nav">
        <button class="nav-btn active" data-tab="dashboard">Dashboard</button>
        <button class="nav-btn" data-tab="engagement">Engagement</button>
        <button class="nav-btn" data-tab="planner">Planner</button>
        <button class="nav-btn" data-tab="downloader">Downloader</button>
        <button class="nav-btn" data-tab="settings">Settings</button>
        <button class="nav-btn" data-tab="logs">Logs</button>
      </div>

      <!-- Tab Contents -->
      <div class="tab-container">
        
        <!-- Dashboard Tab -->
        <div id="tab-dashboard" class="tab-content active">
          <div class="dashboard-overview">
            <div class="metric-grid">
              <div class="metric-card">
                <span class="label">Followers</span>
                <h4 id="stat-followers">-</h4>
              </div>
              <div class="metric-card">
                <span class="label">Engagement</span>
                <h4 id="stat-engagement">-</h4>
              </div>
              <div class="metric-card">
                <span class="label">Total Posts</span>
                <h4 id="stat-posts">-</h4>
              </div>
            </div>
            
            <div class="card-section">
              <div class="section-header">
                <h5>AI Growth Coaching</h5>
                <button id="btn-generate-analysis" class="action-btn-sm">Run Audit</button>
              </div>
              <div id="growth-analysis-result" class="scroll-box-sm">
                <p class="hollow-text">Click "Run Audit" to generate an AI performance analysis of your recent posts.</p>
              </div>
            </div>

            <div class="card-section">
              <h5>Recent Content Performance</h5>
              <div class="table-container">
                <table class="posts-table">
                  <thead>
                    <tr>
                      <th>Post</th>
                      <th>Likes</th>
                      <th>Comments</th>
                      <th>Save</th>
                    </tr>
                  </thead>
                  <tbody id="posts-table-body">
                    <tr><td colspan="4" class="center-text">No data fetched yet.</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>

        <!-- Engagement Tab -->
        <div id="tab-engagement" class="tab-content">
          <div class="automation-strip">
            <div class="toggle-container">
              <label class="switch">
                <input type="checkbox" id="autopilot-toggle">
                <span class="slider round"></span>
              </label>
              <div class="toggle-label">
                <strong>Auto-Pilot replies</strong>
                <span>AI will auto-reply in background</span>
              </div>
            </div>
            <button id="btn-scan-comments" class="primary-btn">Scan Comments</button>
          </div>

          <div class="replies-section">
            <h5>Unreplied Comments (<span id="unreplied-count">0</span>)</h5>
            <div id="comments-queue" class="comments-queue">
              <p class="hollow-text">No comments in queue. Click "Scan Comments" to check.</p>
            </div>
          </div>
        </div>

        <!-- Planner Tab -->
        <div id="tab-planner" class="tab-content">
          <div class="planner-box">
            <div class="planner-input-group">
              <textarea id="planner-topic" placeholder="Describe a specific topic or leave blank for general trending ideas in your niche..."></textarea>
              <button id="btn-generate-plan" class="primary-btn">Draft Post Ideas</button>
            </div>
            
            <div class="planner-results-card">
              <h5>Content Briefs</h5>
              <div id="planner-results" class="scroll-box-md">
                <p class="hollow-text">Your drafted viral concepts will appear here.</p>
              </div>
            </div>
          </div>
        </div>

        <!-- Downloader Tab -->
        <div id="tab-downloader" class="tab-content">
          <div class="downloader-box">
            <div class="downloader-input-group">
              <input type="text" id="downloader-url" placeholder="Paste Instagram Post or Reel URL here...">
              <div class="downloader-btn-row">
                <button id="btn-fetch-media" class="primary-btn">Fetch Media</button>
                <button id="btn-detect-current" class="action-btn">Use Current Post</button>
              </div>
            </div>
            
            <div class="media-download-results" id="downloader-results">
              <p class="hollow-text">Enter a link or click "Use Current Post" to download media.</p>
            </div>
          </div>
        </div>

        <!-- Settings Tab -->
        <div id="tab-settings" class="tab-content">
          <div class="settings-form">
            <div class="form-group">
              <label>Gemini API Key</label>
              <input type="password" id="input-api-key" placeholder="Paste your API key here...">
              <span class="help-text">Your key is stored securely in local browser storage.</span>
            </div>
            
            <div class="form-group">
              <label>Account Niche / Focus</label>
              <textarea id="input-niche" rows="3" placeholder="e.g., Tech Startup Founder sharing SaaS building journey, coding tutorials, and workspace productivity tips."></textarea>
            </div>

            <div class="form-row">
              <div class="form-group half">
                <label>Check Delay (mins)</label>
                <input type="number" id="input-delay" min="5" max="180">
              </div>
              <div class="form-group half">
                <label>Daily Reply Cap</label>
                <input type="number" id="input-cap" min="5" max="100">
              </div>
            </div>

            <button id="btn-save-settings" class="primary-btn">Save Settings</button>
          </div>
        </div>

        <!-- Logs Tab -->
        <div id="tab-logs" class="tab-content">
          <div class="logs-header">
            <h5>Activity Logs</h5>
            <button id="btn-clear-logs" class="action-btn-sm danger">Clear</button>
          </div>
          <div id="logs-display" class="logs-display">
            <!-- Filled dynamically -->
          </div>
        </div>

      </div>
    </div>
  `;
  shadow.appendChild(widgetContainer);

  setupWidgetListeners(shadow);
  loadSavedConfig(shadow);
  
  // Try fetching data right away
  fetchInstagramData();
}

function showLoginOverlay() {
  const strip = shadowRootRef.querySelector('#profile-strip');
  strip.className = 'profile-strip-error';
  strip.innerHTML = `
    <div class="profile-error-box">
      <p>⚠️ Instagram connection not detected.</p>
      <span>Please log in to Instagram in this browser window, then refresh this page to connect the AI.</span>
    </div>
  `;
}

// Load configurations from chrome storage
async function loadSavedConfig(shadow) {
  const data = await chrome.storage.local.get([
    'geminiApiKey', 'niche', 'autoPilot', 'replyDelay', 'dailyLimit', 'currentProfile', 'recentPosts', 'logs'
  ]);

  if (data.geminiApiKey) {
    shadow.querySelector('#input-api-key').value = data.geminiApiKey;
  }
  if (data.niche) {
    shadow.querySelector('#input-niche').value = data.niche;
    currentNiche = data.niche;
  }
  if (data.replyDelay) {
    shadow.querySelector('#input-delay').value = data.replyDelay;
  }
  if (data.dailyLimit) {
    shadow.querySelector('#input-cap').value = data.dailyLimit;
  }
  if (data.autoPilot) {
    shadow.querySelector('#autopilot-toggle').checked = data.autoPilot;
    autoPilotEnabled = data.autoPilot;
  }

  // Restore session data if present
  if (data.currentProfile) {
    currentProfile = data.currentProfile;
    updateDashboardUI();
  }
  if (data.recentPosts) {
    recentPosts = data.recentPosts;
    updateDashboardUI();
  }
  if (data.logs) {
    logs = data.logs;
    updateLogsUI();
  }
}

// Widget Events Handling
function setupWidgetListeners(shadow) {
  const toggleBtn = shadow.querySelector('#insta-ai-toggle');
  const closeBtn = shadow.querySelector('#drawer-close');
  const drawer = shadow.querySelector('#insta-ai-drawer');

  // Toggle Drawer
  toggleBtn.addEventListener('click', () => {
    drawer.classList.remove('closed');
    toggleBtn.classList.add('hidden');
    // Refresh data on opening
    fetchInstagramData();
  });

  closeBtn.addEventListener('click', () => {
    drawer.classList.add('closed');
    toggleBtn.classList.remove('hidden');
  });

  // Tabs switching
  const tabs = shadow.querySelectorAll('.nav-btn');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      
      const tabName = tab.getAttribute('data-tab');
      activeTab = tabName;
      
      shadow.querySelectorAll('.tab-content').forEach(content => {
        content.classList.remove('active');
      });
      shadow.querySelector(`#tab-${tabName}`).classList.add('active');
    });
  });

  // Settings Save
  shadow.querySelector('#btn-save-settings').addEventListener('click', async () => {
    const key = shadow.querySelector('#input-api-key').value.trim();
    const nicheText = shadow.querySelector('#input-niche').value.trim();
    const delayVal = parseInt(shadow.querySelector('#input-delay').value) || 15;
    const limitVal = parseInt(shadow.querySelector('#input-cap').value) || 30;

    await chrome.storage.local.set({
      geminiApiKey: key,
      niche: nicheText,
      replyDelay: delayVal,
      dailyLimit: limitVal
    });

    currentNiche = nicheText;

    // Request background script to update check interval alarm
    chrome.runtime.sendMessage({ action: 'UPDATE_ALARM', delay: delayVal });

    await logMessage('success', 'Extension configuration settings updated.');
    alert('Settings saved successfully!');
  });

  // AutoPilot Toggle
  shadow.querySelector('#autopilot-toggle').addEventListener('change', async (e) => {
    const isChecked = e.target.checked;
    autoPilotEnabled = isChecked;
    await chrome.storage.local.set({ autoPilot: isChecked });
    await logMessage('info', `Autopilot comment responder toggled ${isChecked ? 'ON' : 'OFF'}.`);
  });

  // Scan Comments Button
  shadow.querySelector('#btn-scan-comments').addEventListener('click', () => {
    checkCommentsAndGenerateDrafts();
  });

  // Run Growth Audit Button
  shadow.querySelector('#btn-generate-analysis').addEventListener('click', () => {
    generateGrowthAnalysis();
  });

  // Content planner generation button
  shadow.querySelector('#btn-generate-plan').addEventListener('click', () => {
    const topic = shadow.querySelector('#planner-topic').value.trim();
    generatePlannedContent(topic);
  });

  // Downloader Tab Listeners
  shadow.querySelector('#btn-fetch-media').addEventListener('click', () => {
    const url = shadow.querySelector('#downloader-url').value.trim();
    if (!url) {
      alert('Please paste an Instagram Post or Reel URL first.');
      return;
    }
    const shortcode = getShortcodeFromUrl(url);
    if (!shortcode) {
      alert('Invalid URL. Could not find post or reel shortcode.');
      return;
    }
    fetchAndRenderMedia(shortcode);
  });

  shadow.querySelector('#btn-detect-current').addEventListener('click', () => {
    const shortcode = getShortcodeFromUrl(window.location.href);
    if (!shortcode) {
      alert('You are not currently viewing an Instagram post or reel page. Go to a post and try again, or paste the URL manually.');
      return;
    }
    shadow.querySelector('#downloader-url').value = window.location.href;
    fetchAndRenderMedia(shortcode);
  });

  // Clear logs button
  shadow.querySelector('#btn-clear-logs').addEventListener('click', async () => {
    logs = [];
    await chrome.storage.local.set({ logs: [] });
    updateLogsUI();
  });
}

// Extract shortcode from Instagram URL
function getShortcodeFromUrl(url) {
  const match = url.match(/(?:\/p\/|\/reel\/|\/reels\/)([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

// Convert shortcode to Instagram numeric media ID
function shortcodeToMediaId(shortcode) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let id = 0n;
  for (let i = 0; i < shortcode.length; i++) {
    const char = shortcode[i];
    const idx = alphabet.indexOf(char);
    if (idx === -1) return null;
    id = id * 64n + BigInt(idx);
  }
  return id.toString();
}

// Fetch media info from shortcode (works for other profiles' public posts/reels too!)
async function fetchAndRenderMedia(shortcode) {
  const resultsContainer = shadowRootRef.querySelector('#downloader-results');
  resultsContainer.innerHTML = `
    <div class="ai-loading">
      <div class="spinner"></div>
      <p>Fetching media URLs from Instagram...</p>
    </div>
  `;

  try {
    const mediaId = shortcodeToMediaId(shortcode);
    if (!mediaId) {
      throw new Error('Failed to parse shortcode. Invalid characters found.');
    }

    await logMessage('info', `Resolved shortcode ${shortcode} to Media ID ${mediaId}. Fetching info...`);

    const res = await fetch(`/api/v1/media/${mediaId}/info/`, {
      headers: { 'x-ig-app-id': '936619743392459' }
    });

    if (!res.ok) {
      throw new Error(`Instagram API Error: HTTP ${res.status}`);
    }

    const data = await res.json();
    if (!data || !data.items || data.items.length === 0) {
      throw new Error('No media data returned. The post might be private or deleted.');
    }

    const post = data.items[0];
    const mediaItems = [];
    const postCode = post.code;
    const ownerName = post.user?.username || 'user';

    // 1: Photo, 2: Video, 8: Carousel
    if (post.media_type === 1) {
      const url = post.image_versions2?.candidates?.[0]?.url;
      if (url) {
        mediaItems.push({ type: 'image', url: url, previewUrl: url });
      }
    } else if (post.media_type === 2) {
      const url = post.video_versions?.[0]?.url;
      const previewUrl = post.image_versions2?.candidates?.[0]?.url;
      if (url) {
        mediaItems.push({ type: 'video', url: url, previewUrl: previewUrl || '' });
      }
    } else if (post.media_type === 8 && post.carousel_media) {
      post.carousel_media.forEach(item => {
        if (item.media_type === 1) {
          const url = item.image_versions2?.candidates?.[0]?.url;
          if (url) mediaItems.push({ type: 'image', url: url, previewUrl: url });
        } else if (item.media_type === 2) {
          const url = item.video_versions?.[0]?.url;
          const previewUrl = item.image_versions2?.candidates?.[0]?.url;
          if (url) mediaItems.push({ type: 'video', url: url, previewUrl: previewUrl || '' });
        }
      });
    }

    if (mediaItems.length === 0) {
      throw new Error('Could not find any downloadable images or videos in this post.');
    }

    // Render results
    resultsContainer.innerHTML = `
      <div class="dl-post-card">
        <div class="dl-post-header">
          <strong>@${escapeHTML(ownerName)}</strong>
          <span>Post #${escapeHTML(postCode)}</span>
        </div>
        <div class="dl-caption scroll-box-sm">${escapeHTML(post.caption?.text || 'No caption.')}</div>
        <div class="dl-items-grid">
          ${mediaItems.map((item, idx) => `
            <div class="dl-item-card">
              <img src="${item.previewUrl || 'https://www.instagram.com/static/images/anonymousUser.jpg/d6d7c7c8c69c.jpg'}" class="dl-item-thumb" />
              <button class="primary-btn btn-dl-item" data-index="${idx}">${item.type === 'video' ? 'Download Reel/Video' : 'Download Photo'}</button>
            </div>
          `).join('')}
        </div>
      </div>
    `;

    // Bind click events to download buttons
    const dlBtns = resultsContainer.querySelectorAll('.btn-dl-item');
    dlBtns.forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const idx = parseInt(btn.getAttribute('data-index'));
        const item = mediaItems[idx];
        btn.disabled = true;
        btn.textContent = 'Downloading...';
        
        try {
          const dlRes = await chrome.runtime.sendMessage({
            action: 'DOWNLOAD_MEDIA',
            postCode: `${ownerName}_${postCode}`,
            items: [item]
          });
          if (dlRes && dlRes.success) {
            btn.textContent = '✓ Downloaded';
            await logMessage('success', `Downloaded media item ${idx + 1} from @${ownerName}'s post #${postCode}.`);
          } else {
            throw new Error(dlRes?.error || 'Unknown download error');
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Retry Download';
          await logMessage('error', `Download failed: ${err.message}`);
        }
      });
    });

    await logMessage('success', `Fetched ${mediaItems.length} media items from @${ownerName}'s post #${postCode}.`);

  } catch (err) {
    resultsContainer.innerHTML = `<p class="error-msg">Failed to load media: ${escapeHTML(err.message)}</p>`;
    await logMessage('error', `Media fetch failed: ${err.message}`);
  }
}

// Download a post's media (reel video or photo) via the background downloads API
async function downloadPostMedia(post, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try {
    const response = await chrome.runtime.sendMessage({
      action: 'DOWNLOAD_MEDIA',
      postCode: post.code,
      items: post.mediaItems
    });
    if (response && response.success) {
      await logMessage('success', `Downloading ${post.mediaItems.length} file(s) from post #${post.code}.`);
      if (btn) btn.textContent = '✓';
    } else {
      throw new Error(response?.error || 'No response from background worker.');
    }
  } catch (err) {
    await logMessage('error', `Download failed for post #${post.code}: ${err.message}`);
    if (btn) { btn.disabled = false; btn.textContent = '⬇'; }
  }
}

// UI Rendering Helpers
function updateDashboardUI() {
  if (!shadowRootRef || !currentProfile) return;

  // Profile Strip Update
  const strip = shadowRootRef.querySelector('#profile-strip');
  strip.className = 'profile-strip-connected';
  strip.innerHTML = `
    <img src="${currentProfile.profilePicUrl || 'https://www.instagram.com/static/images/anonymousUser.jpg/d6d7c7c8c69c.jpg'}" alt="profile picture" class="profile-pic" />
    <div class="profile-meta">
      <div class="user-handle">@${escapeHTML(currentProfile.username)}</div>
      <div class="user-fullname">${escapeHTML(currentProfile.fullName || '')}</div>
    </div>
  `;

  // Numerical metrics
  shadowRootRef.querySelector('#stat-followers').textContent = (currentProfile.followerCount || 0).toLocaleString();
  shadowRootRef.querySelector('#stat-posts').textContent = (currentProfile.postCount || 0).toLocaleString();

  // Calculate Engagement Rate
  if (recentPosts.length > 0) {
    let totalEngagements = 0;
    recentPosts.forEach(post => {
      totalEngagements += (post.likes || 0) + (post.commentsCount || 0);
    });
    const avgEngagements = totalEngagements / recentPosts.length;
    const followers = currentProfile.followerCount || 1;
    const engagementRate = ((avgEngagements / followers) * 100).toFixed(2);
    shadowRootRef.querySelector('#stat-engagement').textContent = `${engagementRate}%`;

    // Populate post performance table
    const tableBody = shadowRootRef.querySelector('#posts-table-body');
    tableBody.innerHTML = '';
    
    recentPosts.forEach(post => {
      const row = document.createElement('tr');
      row.innerHTML = `
        <td class="post-cell">
          <a href="${post.link}" target="_blank" class="post-preview-link">
            <img src="${post.thumbnailUrl || 'https://www.instagram.com/static/images/anonymousUser.jpg/d6d7c7c8c69c.jpg'}" class="table-post-thumb" />
            <span class="caption-snippet">${post.caption ? escapeHTML(post.caption.substring(0, 35)) + '...' : 'View Post'}</span>
          </a>
        </td>
        <td>${(post.likes || 0).toLocaleString()}</td>
        <td>${(post.commentsCount || 0).toLocaleString()}</td>
        <td>${post.mediaItems?.length ? `<button class="action-btn-sm download-btn" title="Download ${post.mediaItems[0].type === 'video' ? 'reel' : 'photo'}">⬇</button>` : ''}</td>
      `;
      const dlBtn = row.querySelector('.download-btn');
      if (dlBtn) {
        dlBtn.addEventListener('click', () => downloadPostMedia(post, dlBtn));
      }
      tableBody.appendChild(row);
    });
  } else {
    shadowRootRef.querySelector('#stat-engagement').textContent = '0.00%';
  }
}

function updateEngagementUI() {
  if (!shadowRootRef) return;

  shadowRootRef.querySelector('#unreplied-count').textContent = pendingReplies.length;
  const queue = shadowRootRef.querySelector('#comments-queue');

  if (pendingReplies.length === 0) {
    queue.innerHTML = `<p class="hollow-text">No comments in queue. Click "Scan Comments" to check.</p>`;
    return;
  }

  queue.innerHTML = '';
  pendingReplies.forEach((draft, idx) => {
    const item = document.createElement('div');
    item.className = `comment-card status-${draft.status}`;
    item.innerHTML = `
      <div class="comment-header">
        <div class="commenter-meta">
          <strong>@${escapeHTML(draft.commenterUsername)}</strong>
          <span class="post-ref">on post <a href="https://instagram.com/p/${encodeURIComponent(draft.postCode)}" target="_blank">#${escapeHTML(draft.postCode)}</a></span>
        </div>
        <span class="badge badge-${draft.status}">${draft.status.toUpperCase()}</span>
      </div>
      <div class="comment-body-text">"${escapeHTML(draft.commentText)}"</div>

      <div class="ai-reply-area">
        <div class="area-label">AI Proposed Response:</div>
        <textarea class="reply-edit-box" id="reply-edit-${idx}" ${draft.status === 'posted' || draft.status === 'posting' ? 'disabled' : ''}>${escapeHTML(draft.draftText)}</textarea>
      </div>

      <div class="card-actions">
        ${draft.status === 'posted' ? `
          <div class="posted-indicator">✔️ Sent Successfully</div>
        ` : draft.status === 'posting' ? `
          <div class="sending-spinner"><div class="spinner-small"></div> Sending...</div>
        ` : `
          <button class="action-btn approve-btn" data-index="${idx}">Send Reply</button>
          <button class="action-btn regenerate-btn" data-index="${idx}">Regen</button>
        `}
      </div>
    `;
    queue.appendChild(item);

    // Bind action listeners
    if (draft.status !== 'posted' && draft.status !== 'posting') {
      const editBox = item.querySelector(`#reply-edit-${idx}`);
      editBox.addEventListener('input', (e) => {
        pendingReplies[idx].draftText = e.target.value;
      });

      item.querySelector('.approve-btn').addEventListener('click', () => {
        draft.status = 'posting';
        updateEngagementUI();
        postCommentReply(draft, idx);
      });

      item.querySelector('.regenerate-btn').addEventListener('click', async () => {
        draft.status = 'pending';
        draft.draftText = 'Regenerating response...';
        updateEngagementUI();

        try {
          const systemInstruction = `You are the AI manager of an Instagram account in the "${currentNiche}" niche. Your username is @${currentProfile.username}.
Draft a natural, friendly, and brief reply to a comment on one of your posts.
Guidelines:
- Keep the reply 1-2 sentences max.
- Sound conversational, human, and warm. Avoid corporate or robotic phrasing.
- Mention details from their comment or the post caption if relevant.
- Do not use hashtags. Do not wrap the output in quotes. Return ONLY the raw reply text.`;

          const prompt = `Post Caption Context: "${draft.postCaption}"
Commenter: @${draft.commenterUsername}
Comment: "${draft.commentText}"
Generate the perfect reply:`;

          const response = await chrome.runtime.sendMessage({
            action: 'CALL_GEMINI',
            prompt,
            systemInstruction
          });

          if (response && response.success) {
            draft.draftText = response.text.trim();
            draft.status = 'drafted';
            await logMessage('success', `Regenerated reply for @${draft.commenterUsername}`);
          } else {
            const errMsg = response?.error || 'No response from background worker.';
            draft.status = 'error';
            draft.draftText = `Error: ${errMsg}`;
            await logMessage('error', `Failed to regenerate reply: ${errMsg}`);
          }
        } catch (e) {
          draft.status = 'error';
          draft.draftText = 'Error generating reply.';
        }
        updateEngagementUI();
      });
    }
  });
}

function updateLogsUI() {
  if (!shadowRootRef) return;
  const logsDisplay = shadowRootRef.querySelector('#logs-display');
  if (!logsDisplay) return;

  if (logs.length === 0) {
    logsDisplay.innerHTML = `<p class="hollow-text">No activity logged.</p>`;
    return;
  }

  logsDisplay.innerHTML = '';
  logs.forEach(log => {
    const timeStr = new Date(log.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const logItem = document.createElement('div');
    logItem.className = `log-item ${log.type}`;
    logItem.innerHTML = `
      <span class="log-time">[${timeStr}]</span>
      <span class="log-text">${escapeHTML(log.message)}</span>
    `;
    logsDisplay.appendChild(logItem);
  });
}

// Listen for autopilot background check triggers
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'TRIGGER_AUTOPILOT_CHECK') {
    checkCommentsAndGenerateDrafts()
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});

// Keep state in sync when settings change in another tab
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.autoPilot) {
    autoPilotEnabled = !!changes.autoPilot.newValue;
    const toggle = shadowRootRef?.querySelector('#autopilot-toggle');
    if (toggle) toggle.checked = autoPilotEnabled;
  }
  if (changes.niche) {
    currentNiche = changes.niche.newValue || 'General Growth & Engagement';
  }
});

// Init Extension on load
// Add delay to let page fully mount
setTimeout(injectAIWidget, 1500);
