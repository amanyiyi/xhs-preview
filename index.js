const express = require('express');
const fetch = require('node-fetch');
const app = express();
const PORT = process.env.PORT || 3000;
const AI_BASE_URL = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || '';
const PROXY_API_KEY = process.env.PROXY_API_KEY || '';

function getProviderConfig(pathname) {
  if (pathname.startsWith('/v1/deepseek')) {
    return {
      baseUrl: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, ''),
      apiKey: process.env.DEEPSEEK_API_KEY || '',
      model: process.env.DEEPSEEK_MODEL || 'deepseek-flash'
    };
  }

  if (pathname.startsWith('/v1/openai')) {
    return {
      baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
      apiKey: process.env.OPENAI_API_KEY || '',
      model: process.env.OPENAI_MODEL || ''
    };
  }

  return {
    baseUrl: AI_BASE_URL,
    apiKey: AI_API_KEY,
    model: AI_MODEL
  };
}
const REQUEST_TIMEOUT_MS = 15000;
const MAX_IMAGE_COUNT = 20;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_COMMENT_COUNT = 50;
const MAX_COMMENT_PAGES = 5;
const XHS_HOSTS = new Set([
  'xhslink.cn',
  'xhslink.com',
  'www.xhslink.com',
  'xiaohongshu.com',
  'www.xiaohongshu.com',
  'rednote.com',
  'www.rednote.com'
]);

app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

// The frontend is usually hosted on a different origin.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function requireProxyKey(req, res, next) {
  if (!PROXY_API_KEY) {
    return res.status(503).json({
      error: 'Proxy is not configured. Set PROXY_API_KEY.'
    });
  }

  const authorization = req.headers.authorization || '';
  if (authorization !== `Bearer ${PROXY_API_KEY}`) {
    return res.status(401).json({
      error: 'Invalid API key'
    });
  }

  next();
}

function sendJsonRpc(res, id, result) {
  res.json({
    jsonrpc: '2.0',
    id,
    result
  });
}

function sendJsonRpcError(res, id, code, message) {
  res.status(200).json({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message }
  });
}

function mcpText(note) {
  const comments = note.comments
    .map((comment) => `${comment.user || '匿名'}：${comment.content}`)
    .join('\n');

  const lines = [
    '以下内容已由服务器从小红书页面抓取，请直接阅读，不要尝试打开原链接。',
    `标题：${note.title || '（空）'}`
  ];

  if (note.author) lines.push(`作者：${note.author}`);
  if (note.desc) lines.push(`正文：${note.desc}`);
  if (comments) {
    lines.push(`评论区：\n${comments}`);
  } else if (note.commentStatus) {
    lines.push(`评论状态：${note.commentStatus.message}`);
  }
  lines.push(`图片数量：${note.images.length}`);
  lines.push(`原链接：${note.url}`);
  return lines.join('\n');
}

async function handleMcp(req, res) {
  const authorization = req.headers.authorization || '';
  if (!PROXY_API_KEY) {
    return sendJsonRpcError(res, req.body?.id, -32000, 'PROXY_API_KEY is not configured');
  }
  if (authorization !== `Bearer ${PROXY_API_KEY}`) {
    return sendJsonRpcError(res, req.body?.id, -32001, 'Invalid API key');
  }

  const { id, method, params = {} } = req.body || {};

  // MCP clients send notifications without an id. They do not need a response.
  if (id === undefined && method?.startsWith('notifications/')) {
    return res.sendStatus(202);
  }

  if (method === 'initialize') {
    return sendJsonRpc(res, id, {
      protocolVersion: params.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: {
        name: 'xhs-preview',
        version: '1.0.0'
      }
    });
  }

  if (method === 'ping') {
    return sendJsonRpc(res, id, {});
  }

  if (method === 'tools/list') {
    return sendJsonRpc(res, id, {
      tools: [{
        name: 'xhs_parse',
        description: '读取小红书链接的标题、正文、作者、图片和评论。把用户分享的小红书链接传给 url。',
        inputSchema: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: '小红书链接，例如 https://xhslink.cn/o/xxxx'
            },
            includeImages: {
              type: 'boolean',
              description: '是否返回图片，默认 true'
            }
          },
          required: ['url']
        }
      }]
    });
  }

  if (method === 'tools/call') {
    if (params.name !== 'xhs_parse') {
      return sendJsonRpcError(res, id, -32602, 'Unknown tool');
    }

    try {
      const url = params.arguments?.url;
      const note = await parseXhsNote(url);
      if (!note) throw new Error('Invalid Xiaohongshu URL');

      const includeImages = params.arguments?.includeImages !== false;
      const content = [{
        type: 'text',
        text: mcpText(note)
      }];

      if (includeImages) {
        const imageData = (await Promise.all(
          note.images.slice(0, 10).map(downloadImageAsData)
        )).filter(Boolean);

        for (const image of imageData) {
          content.push({
            type: 'image',
            data: image.base64,
            mimeType: image.mime
          });
        }
      }

      return sendJsonRpc(res, id, {
        content,
        structuredContent: { note }
      });
    } catch (error) {
      return sendJsonRpc(res, id, {
        isError: true,
        content: [{ type: 'text', text: `读取小红书失败：${error.message}` }]
      });
    }
  }

  return sendJsonRpcError(res, id, -32601, `Method not found: ${method}`);
}

function normalizeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim().startsWith('//') ? `https:${value.trim()}` : value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractXhsUrlFromText(value) {
  if (typeof value !== 'string') return null;

  const matches = value.match(
    /https?:\/\/(?:[\w-]+\.)?(?:xhslink\.cn|xhslink\.com|xiaohongshu\.com|rednote\.com)(?:\/[^\s"'<>]*)?/gi
  );

  if (!matches?.length) return null;

  return matches[matches.length - 1]
    .replace(/[),.，。！？；：】）》]+$/, '');
}

function extractNoteId(url) {
  const match = url.match(
    /(?:\/explore\/|\/discovery\/item\/|\/item\/)([a-zA-Z0-9_-]{8,})/
  );
  return match?.[1] || '';
}

function isAllowedXhsHost(hostname) {
  const host = hostname.toLowerCase();
  return (
    XHS_HOSTS.has(host) ||
    host.endsWith('.xiaohongshu.com') ||
    host.endsWith('.xhslink.com') ||
    host.endsWith('.rednote.com') ||
    host.endsWith('.xhscdn.com')
  );
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      redirect: 'follow',
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

function collectCookies(response, cookieJar) {
  const setCookies = response.headers.raw?.()['set-cookie'] || [];

  for (const value of setCookies) {
    const pair = value.split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator > 0) {
      cookieJar.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  }
}

async function fetchXhsDocument(initialUrl) {
  let currentUrl = initialUrl.toString();
  const cookieJar = new Map();

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await fetchWithTimeout(currentUrl, {
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh-Hans;q=0.9',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        ...(cookieJar.size
          ? { Cookie: [...cookieJar].map(([name, value]) => `${name}=${value}`).join('; ') }
          : {})
      }
    });

    collectCookies(response, cookieJar);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('Xiaohongshu redirect did not include a location');
      }

      const nextUrl = new URL(location, currentUrl);
      if (!isAllowedXhsHost(nextUrl.hostname)) {
        throw new Error('Redirected to an unsupported host');
      }

      currentUrl = nextUrl.toString();
      continue;
    }

    return {
      response,
      finalUrl: currentUrl,
      cookieHeader: [...cookieJar]
        .map(([name, value]) => `${name}=${value}`)
        .join('; ')
    };
  }

  throw new Error('Too many Xiaohongshu redirects');
}

function extractXsecToken(...values) {
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;

    try {
      const url = new URL(value);
      const token = url.searchParams.get('xsec_token');
      if (token) return token;
    } catch {
      // The value may be HTML rather than a URL.
    }

    const match = value.match(/[?&]xsec_token(?:%3D|=)([^&#"'\s]+)/i);
    if (match?.[1]) {
      return decodeURIComponent(match[1]);
    }
  }

  return '';
}

function firstValue(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '');
}

function toCount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;

  const text = value.trim();
  if (!text) return null;
  const wan = text.match(/^([\d.]+)万$/);
  if (wan) return Math.round(Number(wan[1]) * 10000);
  const number = Number(text.replace(/,/g, ''));
  return Number.isFinite(number) ? number : null;
}

function normalizeComment(comment) {
  const user = comment.userInfo || comment.user || {};
  return {
    id: comment.id || comment.commentId || '',
    user: user.nickname || user.name || comment.nickname || '',
    content: comment.content || comment.text || comment.comment || '',
    likeCount: toCount(firstValue(comment.likeCount, comment.like_count, comment.likes)),
    ipLocation: comment.ipLocation || comment.ip_location || '',
    createTime: comment.createTime || comment.create_time || comment.time || '',
    replyCount: toCount(firstValue(comment.subCommentCount, comment.sub_comment_count, comment.replyCount))
  };
}

async function fetchXhsComments({ noteId, xsecToken, pageUrl, cookieHeader }) {
  const a1CookieAvailable = /(?:^|;\s*)a1=/.test(cookieHeader || '');

  if (!noteId) {
    return {
      status: 'unavailable',
      message: '缺少 noteId，无法请求评论接口',
      comments: [],
      totalCount: null,
      a1CookieAvailable
    };
  }

  if (!xsecToken) {
    return {
      status: 'unavailable',
      message: '缺少 xsec_token，评论接口无法验证这篇笔记',
      comments: [],
      totalCount: null,
      a1CookieAvailable
    };
  }

  let cursor = '';
  const comments = [];
  let totalCount = null;
  let lastFailure = '评论接口未返回数据';

  for (let page = 0; page < MAX_COMMENT_PAGES && comments.length < MAX_COMMENT_COUNT; page += 1) {
    const query = new URLSearchParams({
      note_id: noteId,
      cursor,
      top_comment_id: '',
      image_formats: 'jpg,webp,avif',
      xsec_token: xsecToken
    });

    const endpoints = [
      `https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?${query}`,
      `https://www.xiaohongshu.com/api/sns/web/v2/comment/page?${query}`
    ];

    let pageResult = null;

    for (const endpoint of endpoints) {
      try {
        const response = await fetchWithTimeout(endpoint, {
          headers: {
            Accept: 'application/json, text/plain, */*',
            Referer: pageUrl,
            Origin: 'https://www.xiaohongshu.com',
            'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
            ...(cookieHeader ? { Cookie: cookieHeader } : {})
          }
        });

        const raw = await response.text();
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {
          body = null;
        }

        if (!response.ok || !body) {
          lastFailure = `评论接口 HTTP ${response.status}`;
          continue;
        }

        if (body.success === false || body.code === -1 || body.code === 104) {
          lastFailure = body.msg || body.message || '评论接口拒绝了请求';
          continue;
        }

        pageResult = body.data || body;
        break;
      } catch (error) {
        lastFailure = error.message;
      }
    }

    if (!pageResult) break;

    const rawComments =
      pageResult.comments ||
      pageResult.comment_list ||
      pageResult.commentList ||
      [];

    const normalized = rawComments
      .map(normalizeComment)
      .filter((comment) => comment.content);

    comments.push(...normalized);

    totalCount = toCount(firstValue(
      pageResult.total,
      pageResult.totalCount,
      pageResult.commentCount,
      pageResult.comment_count
    )) ?? totalCount;

    const nextCursor = pageResult.cursor || pageResult.nextCursor || '';
    const hasMore = pageResult.hasMore ?? pageResult.has_more ?? Boolean(nextCursor);

    if (!hasMore || !nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  const uniqueComments = [...new Map(
    comments.map((comment, index) => [comment.id || `${comment.user}-${comment.content}-${index}`, comment])
  ).values()].slice(0, MAX_COMMENT_COUNT);

  if (uniqueComments.length > 0) {
    return {
      status: 'ok',
      message: '评论已抓取',
      comments: uniqueComments,
      totalCount: totalCount ?? uniqueComments.length,
      a1CookieAvailable
    };
  }

  if (totalCount === 0) {
    return {
      status: 'empty',
      message: '评论接口确认这篇笔记没有公开评论',
      comments: [],
      totalCount: 0,
      a1CookieAvailable
    };
  }

  return {
    status: 'unavailable',
    message: `评论暂时无法读取：${lastFailure}。可能需要登录或接口签名`,
    comments: [],
    totalCount,
    a1CookieAvailable
  };
}

function extractXhsUrl(messages) {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') continue;

    const text = typeof message.content === 'string'
      ? message.content
      : JSON.stringify(message.content || '');

    const url = extractXhsUrlFromText(text);
    if (url) return url;
  }

  return null;
}

function readInitialState(html) {
  const marker = /window\.__INITIAL_STATE__\s*=\s*/;
  const match = marker.exec(html);
  if (!match || match.index === undefined) return null;

  const start = match.index + match[0].length;
  const firstBrace = html.indexOf('{', start);
  if (firstBrace < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = firstBrace; i < html.length; i += 1) {
    const char = html[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(html.slice(firstBrace, i + 1));
      }
    }
  }

  return null;
}

function readMeta(html, name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<meta[^>]+(?:name|property)=["']${escapedName}["'][^>]+content=["']([^"']*)["']`,
    'i'
  );
  return html.match(pattern)?.[1] || '';
}

async function parseXhsNote(url) {
  const extractedUrl = extractXhsUrlFromText(url) || url;
  const noteUrl = normalizeUrl(extractedUrl);
  if (!noteUrl || !isAllowedXhsHost(noteUrl.hostname)) return null;

  const documentResult = await fetchXhsDocument(noteUrl);
  const response = documentResult.response;

  if (!response.ok) throw new Error(`Xiaohongshu returned HTTP ${response.status}`);

  const html = await response.text();
  const pageUrl = readMeta(html, 'og:url');
  const resolvedUrl = normalizeUrl(documentResult.finalUrl) || normalizeUrl(pageUrl) || normalizeUrl(response.url) || noteUrl;
  if (!isAllowedXhsHost(resolvedUrl.hostname)) {
    throw new Error('Redirected to an unsupported host');
  }
  const noteId = extractNoteId(resolvedUrl.toString()) || extractNoteId(noteUrl.toString());
  const xsecToken = extractXsecToken(
    documentResult.finalUrl,
    pageUrl,
    html
  );
  let state = null;

  try {
    state = readInitialState(html);
  } catch (error) {
    console.error('Cannot parse initial state:', error.message);
  }

  const noteData =
    state?.noteData?.data?.noteData ||
    state?.noteData?.normalNotePreloadData ||
    state?.noteData?.data?.note ||
    state?.note?.data?.note ||
    state?.note?.noteData ||
    state?.noteData;
  const data = noteData || {};
  const interaction = data.interactInfo || data.interact_info || data.interactionInfo || data.interaction_info || data.interaction || {};
  const authorData = data.user || data.userInfo || data.user_info || data.author || {};
  const commentResult = await fetchXhsComments({
    noteId,
    xsecToken,
    pageUrl: resolvedUrl.toString(),
    cookieHeader: documentResult.cookieHeader
  });
  if (!noteData) {
    const title = readMeta(html, 'og:title') || html.match(/<title[^>]*>(.*?)<\/title>/i)?.[1] || '';
    const desc = readMeta(html, 'og:description') || readMeta(html, 'description');
    const image = readMeta(html, 'og:image');

    if (title || desc || image) {
      return {
        url: resolvedUrl.toString(),
        noteId,
        title,
        author: typeof authorData === 'string' ? authorData : (authorData.nickname || ''),
        desc,
        images: image ? [image] : [],
        imageCount: image ? 1 : 0,
        likedCount: null,
        commentCount: commentResult.totalCount,
        collectedCount: null,
        comments: commentResult.comments,
        commentStatus: {
          status: commentResult.status,
          message: commentResult.message,
          xsecTokenAvailable: Boolean(xsecToken),
          a1CookieAvailable: commentResult.a1CookieAvailable
        },
        xsecTokenAvailable: Boolean(xsecToken)
      };
    }

    throw new Error('Cannot find note data. The note may require login or may be unavailable.');
  }

  const images = [
    ...(noteData.imageList || []),
    ...(noteData.images || [])
  ].map((img) => {
    if (typeof img === 'string') return img;
    return img.url || img.originUrl || img.infoList?.[0]?.url;
  }).filter(Boolean);
  const author = typeof authorData === 'string'
    ? authorData
    : (authorData.nickname || authorData.name || '');

  const likedCount = toCount(firstValue(
    data.likedCount,
    data.liked_count,
    interaction.likedCount,
    interaction.liked_count,
    interaction.likeCount
  ));

  const collectedCount = toCount(firstValue(
    data.collectedCount,
    data.collected_count,
    interaction.collectedCount,
    interaction.collected_count,
    interaction.collectCount
  ));

  const noteCommentCount = toCount(firstValue(
    data.commentCount,
    data.comment_count,
    interaction.commentCount,
    interaction.comment_count
  ));

  return {
    url: resolvedUrl.toString(),
    noteId,
    title: noteData.title || '',
    author,
    desc: noteData.desc || noteData.description || noteData.noteDesc || noteData.content || '',
    images,
    imageCount: images.length,
    likedCount,
    commentCount: commentResult.totalCount ?? noteCommentCount,
    collectedCount,
    comments: commentResult.comments,
    commentStatus: {
      status: commentResult.status,
      message: commentResult.message,
      xsecTokenAvailable: Boolean(xsecToken),
      a1CookieAvailable: commentResult.a1CookieAvailable
    },
    xsecTokenAvailable: Boolean(xsecToken)
  };
}

async function downloadImageAsData(url) {
  const imageUrl = normalizeUrl(url);
  if (!imageUrl || !isAllowedXhsHost(imageUrl.hostname)) return null;

  const response = await fetchWithTimeout(imageUrl.toString(), {
    headers: {
      Referer: 'https://www.xiaohongshu.com/',
      Origin: 'https://www.xiaohongshu.com',
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    }
  });
  if (!response.ok) return null;

  const contentLength = Number(response.headers.get('content-length'));
  if (contentLength > MAX_IMAGE_BYTES) return null;

  const buffer = await response.buffer();
  if (buffer.length > MAX_IMAGE_BYTES) return null;

  const mime = response.headers.get('content-type') || 'image/jpeg';
  return {
    url: imageUrl.toString(),
    mime,
    base64: buffer.toString('base64'),
    dataUrl: `data:${mime};base64,${buffer.toString('base64')}`
  };
}

async function getXhsAiContent(url) {
  const note = await parseXhsNote(url);
  const imageResults = await Promise.all(note.images.slice(0, MAX_IMAGE_COUNT).map(downloadImageAsData));

  return {
    text: [
      '下面是用户提供的小红书笔记内容，请结合图片回答用户问题。',
      `标题：${note.title}`,
      `作者：${note.author}`,
      `正文：${note.desc}`,
      `评论摘要：${note.comments.map((comment) => `${comment.user}: ${comment.content}`).join('；')}`,
      `原链接：${note.url}`
    ].join('\n'),
    images: imageResults.filter(Boolean).map((image) => ({
      type: 'image_url',
      image_url: { url: image.dataUrl }
    }))
  };
}

function parseErrorStatus(message) {
  if (message.includes('Invalid') || message.includes('Only Xiaohongshu')) return 400;
  if (message.includes('HTTP 401') || message.includes('HTTP 403')) return 502;
  if (message.includes('require login') || message.includes('deleted')) return 404;
  return 502;
}

async function handleParse(req, res) {
  try {
    const url = req.method === 'GET' ? req.query.url : req.body.url;
    const note = await parseXhsNote(url);
    if (!note) return res.status(400).json({ ok: false, error: 'Invalid Xiaohongshu URL' });

    const includeImages = req.method === 'GET'
      ? req.query.includeImages !== 'false'
      : req.body.includeImages !== false;
    const imageData = includeImages
      ? (await Promise.all(note.images.slice(0, MAX_IMAGE_COUNT).map(downloadImageAsData))).filter(Boolean)
      : [];

    res.json({
      ok: true,
      note: {
        ...note,
        imageData
      }
    });
  } catch (error) {
    console.error('Error parsing xhs note:', error);
    res.status(parseErrorStatus(error.message)).json({
      ok: false,
      error: error.message
    });
  }
}

app.get('/api/parse', requireProxyKey, handleParse);
app.post('/api/parse', requireProxyKey, handleParse);

// 1. 抓取笔记数据
app.post('/api/xhs-card', async (req, res) => {
  try {
    const note = await parseXhsNote(req.body.url);
    if (!note) return res.status(400).json({ error: 'Invalid Xiaohongshu URL' });

    res.json({
      ok: true,
      note
    });
  } catch (err) {
    console.error('Error fetching xhs card:', err);
    res.status(parseErrorStatus(err.message)).json({ error: err.message });
  }
});

// 2. 下载图片并转 base64
app.post('/api/xhs-images', async (req, res) => {
  try {
    const { urls } = req.body;
    if (!Array.isArray(urls)) {
      return res.status(400).json({ error: 'Missing or invalid urls array' });
    }
    if (urls.length > MAX_IMAGE_COUNT) {
      return res.status(400).json({ error: `A maximum of ${MAX_IMAGE_COUNT} images is supported` });
    }

    const images = await Promise.all(urls.map(async (url) => {
      try {
        const imageUrl = normalizeUrl(url);
        if (!imageUrl || !isAllowedXhsHost(imageUrl.hostname)) {
          return { url, error: 'Image URL is not allowed' };
        }

        const image = await downloadImageAsData(imageUrl.toString());
        if (!image) return { url, error: 'Unable to download image' };
        return { url, base64: image.base64, mime: image.mime };
      } catch (err) {
        return { url, error: err.name === 'AbortError' ? 'Request timed out' : err.message };
      }
    }));

    res.json({ ok: true, images });
  } catch (err) {
    console.error('Error fetching xhs images:', err);
    res.status(500).json({ error: err.message });
  }
});

// MCP endpoint for Aru and other MCP clients.
app.post('/mcp', handleMcp);

// 将请求转发给 OpenAI 兼容的 AI 服务，自动处理消息中的小红书链接。
async function handleAiChat(req, res) {
  try {
    let { messages, temperature = 0.7 } = req.body;
    const provider = getProviderConfig(req.path);

    if (!provider.apiKey || !provider.model) {
      return res.status(503).json({
        error: 'AI service is not configured for this provider.'
      });
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: 'messages must be a non-empty array'
      });
    }

    const xhsUrl = extractXhsUrl(messages);
    if (xhsUrl) {
      const xhsContent = await getXhsAiContent(xhsUrl);
      const lastUserMessage = [...messages].reverse().find((message) => message.role === 'user');

      if (lastUserMessage) {
        const originalContent = typeof lastUserMessage.content === 'string'
          ? lastUserMessage.content
          : JSON.stringify(lastUserMessage.content);

        lastUserMessage.content = [
          { type: 'text', text: `${xhsContent.text}\n\n用户问题：\n${originalContent}` },
          ...xhsContent.images
        ];
      }
    }

    const response = await fetchWithTimeout(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`
      },
      body: JSON.stringify({
        model: provider.model,
        messages,
        temperature,
        stream: false
      })
    });

    const data = await response.json();

    if (!response.ok) {
      return res.status(502).json({
        error: data.error?.message || `AI service returned HTTP ${response.status}`
      });
    }

    res.json(data);
  } catch (error) {
    console.error('Error calling AI service:', error);

    res.status(500).json({
      error: error.name === 'AbortError' ? 'AI request timed out' : error.message
    });
  }
}

app.post('/api/chat', handleAiChat);
app.post('/v1/chat/completions', requireProxyKey, handleAiChat);
app.post('/v1/deepseek/chat/completions', requireProxyKey, handleAiChat);
app.post('/v1/openai/chat/completions', requireProxyKey, handleAiChat);

// Some AI clients use this endpoint to discover available models.
app.get('/v1/models', requireProxyKey, (req, res) => {
  const provider = getProviderConfig(req.path);
  res.json({
    object: 'list',
    data: provider.model
      ? [{ id: provider.model, object: 'model', owned_by: 'custom' }]
      : []
  });
});

app.get('/v1/deepseek/models', requireProxyKey, (req, res) => {
  const provider = getProviderConfig('/v1/deepseek');
  res.json({
    object: 'list',
    data: provider.model
      ? [{ id: provider.model, object: 'model', owned_by: 'deepseek' }]
      : []
  });
});

app.get('/v1/openai/models', requireProxyKey, (req, res) => {
  const provider = getProviderConfig('/v1/openai');
  res.json({
    object: 'list',
    data: provider.model
      ? [{ id: provider.model, object: 'model', owned_by: 'openai' }]
      : []
  });
});

// 健康检查
app.get('/', (req, res) => {
  res.json({ ok: true, service: 'XHS Preview Service' });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
