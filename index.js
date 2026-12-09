const express = require('express');
const fetch = require('node-fetch');

const app = express();
const PORT = process.env.PORT || 3000;

const AI_BASE_URL = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || '';
const PROXY_API_KEY = process.env.PROXY_API_KEY || '';

const REQUEST_TIMEOUT_MS = 15000;
const MAX_IMAGE_COUNT = 20;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const XHS_HOSTS = new Set([
  'xhslink.cn',
  'xhslink.com',
  'xiaohongshu.com',
  'www.xiaohongshu.com'
]);

app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});

function getProviderConfig(pathname) {
  if (pathname.startsWith('/v1/deepseek')) {
    return {
      baseUrl: (
        process.env.DEEPSEEK_BASE_URL ||
        'https://api.deepseek.com'
      ).replace(/\/$/, ''),
      apiKey: process.env.DEEPSEEK_API_KEY || '',
      model: process.env.DEEPSEEK_MODEL || 'deepseek-flash'
    };
  }

  if (pathname.startsWith('/v1/openai')) {
    return {
      baseUrl: (
        process.env.OPENAI_BASE_URL ||
        'https://api.openai.com/v1'
      ).replace(/\/$/, ''),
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

function requireProxyKey(req, res, next) {
  if (!PROXY_API_KEY) {
    return res.status(503).json({
      error: 'PROXY_API_KEY is not configured'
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
    error: {
      code,
      message
    }
  });
}

function normalizeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }

  try {
    const url = new URL(
      value.trim().startsWith('//')
        ? `https:${value.trim()}`
        : value.trim()
    );

    if (!['http:', 'https:'].includes(url.protocol)) {
      return null;
    }

    return url;
  } catch {
    return null;
  }
}

function isAllowedXhsHost(hostname) {
  const host = hostname.toLowerCase();

  return (
    XHS_HOSTS.has(host) ||
    host.endsWith('.xiaohongshu.com') ||
    host.endsWith('.xhscdn.com')
  );
}

function extractXhsUrlFromText(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const matches = value.match(
    /https?:\/\/(?:xhslink\.cn|xhslink\.com|(?:www\.)?xiaohongshu\.com)(?:\/[^\s"'<>]*)?/gi
  );

  if (!matches || matches.length === 0) {
    return null;
  }

  return matches[matches.length - 1]
    .replace(/[),.，。！？；：】）》]+$/, '');
}

function extractXhsUrl(messages) {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') {
      continue;
    }

    const text =
      typeof message.content === 'string'
        ? message.content
        : JSON.stringify(message.content || '');

    const url = extractXhsUrlFromText(text);

    if (url) {
      return url;
    }
  }

  return null;
}

function extractNoteId(url) {
  const match = url.match(
    /(?:\/explore\/|\/discovery\/item\/|\/item\/)([a-zA-Z0-9_-]{8,})/
  );

  return match?.[1] || '';
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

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

function readInitialState(html) {
  const marker = /window\.__INITIAL_STATE__\s*=\s*/;
  const match = marker.exec(html);

  if (!match || match.index === undefined) {
    return null;
  }

  const start = match.index + match[0].length;
  const firstBrace = html.indexOf('{', start);

  if (firstBrace < 0) {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = firstBrace; i < html.length; i += 1) {
    const char = html[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }

      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;

      if (depth === 0) {
        const jsonText = html.slice(firstBrace, i + 1);
        return JSON.parse(jsonText);
      }
    }
  }

  return null;
}

function readMeta(html, name) {
  const escapedName = name.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&'
  );

  const pattern = new RegExp(
    `<meta[^>]+(?:name|property)=["']${escapedName}["'][^>]+content=["']([^"']*)["']`,
    'i'
  );

  return html.match(pattern)?.[1] || '';
}

function findComments(data, state) {
  const candidates = [
    data?.comments,
    data?.commentList,
    state?.comment?.data?.comments,
    state?.comment?.data?.commentList,
    state?.commentData?.comments,
    state?.comments
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  return [];
}

async function parseXhsNote(input) {
  const extractedUrl = extractXhsUrlFromText(input) || input;
  const inputUrl = normalizeUrl(extractedUrl);

  if (!inputUrl || !isAllowedXhsHost(inputUrl.hostname)) {
    throw new Error('Only Xiaohongshu URLs are supported');
  }

  const response = await fetchWithTimeout(
    inputUrl.toString(),
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh-Hans;q=0.9',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache'
      }
    }
  );

  if (!response.ok) {
    throw new Error(
      `Xiaohongshu returned HTTP ${response.status}`
    );
  }

  const html = await response.text();

  const pageUrl = readMeta(html, 'og:url');

  const resolvedUrl =
    normalizeUrl(pageUrl) ||
    normalizeUrl(response.url) ||
    inputUrl;

  if (!isAllowedXhsHost(resolvedUrl.hostname)) {
    throw new Error('Redirected to an unsupported host');
  }

  const noteId =
    extractNoteId(resolvedUrl.toString()) ||
    extractNoteId(inputUrl.toString());

  let state = null;

  try {
    state = readInitialState(html);
  } catch (error) {
    console.error(
      'Cannot parse initial state:',
      error.message
    );
  }

  let noteData =
    state?.noteData?.data?.noteData ||
    state?.noteData?.normalNotePreloadData ||
    state?.noteData?.data?.note ||
    state?.note?.data?.note ||
    state?.note?.noteData ||
    state?.noteData;

  if (!noteData) {
    const title =
      readMeta(html, 'og:title') ||
      html.match(/<title[^>]*>(.*?)<\/title>/i)?.[1] ||
      '';

    const desc =
      readMeta(html, 'og:description') ||
      readMeta(html, 'description') ||
      '';

    const image = readMeta(html, 'og:image');

    if (title || desc || image) {
      noteData = {
        title,
        desc,
        user: {},
        imageList: image
          ? [{ url: image }]
          : [],
        comments: []
      };
    }
  }

  if (!noteData) {
    throw new Error(
      'Cannot find note data. The note may require login or may be unavailable.'
    );
  }

  const images = [
    ...(noteData.imageList || []),
    ...(noteData.images || [])
  ]
    .map((image) => {
      if (typeof image === 'string') {
        return image;
      }

      return (
        image.url ||
        image.originUrl ||
        image.infoList?.[0]?.url
      );
    })
    .filter(Boolean);

  const rawComments = findComments(noteData, state);

  const comments = rawComments
    .slice(0, 50)
    .map((comment) => ({
      user:
        comment.user?.nickname ||
        comment.user?.name ||
        comment.nickname ||
        '',
      content:
        comment.content ||
        comment.text ||
        comment.comment ||
        '',
      ipLocation: comment.ipLocation || ''
    }))
    .filter((comment) => comment.content);

  return {
    url: resolvedUrl.toString(),
    noteId,
    title: noteData.title || '',
    author:
      noteData.user?.nickname ||
      noteData.author?.nickname ||
      noteData.author ||
      '',
    desc:
      noteData.desc ||
      noteData.description ||
      noteData.noteDesc ||
      noteData.content ||
      '',
    images,
    imageCount: images.length,
    likedCount:
      noteData.likedCount ||
      noteData.liked_count ||
      0,
    commentCount:
      noteData.commentCount ||
      noteData.comment_count ||
      0,
    collectedCount:
      noteData.collectedCount ||
      noteData.collected_count ||
      0,
    comments
  };
}

async function downloadImageAsData(url) {
  const imageUrl = normalizeUrl(url);

  if (!imageUrl || !isAllowedXhsHost(imageUrl.hostname)) {
    return null;
  }

  const response = await fetchWithTimeout(
    imageUrl.toString(),
    {
      headers: {
        Referer: 'https://www.xiaohongshu.com/',
        Origin: 'https://www.xiaohongshu.com',
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
      }
    }
  );

  if (!response.ok) {
    return null;
  }

  const contentLength = Number(
    response.headers.get('content-length')
  );

  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_IMAGE_BYTES
  ) {
    return null;
  }

  const buffer = await response.buffer();

  if (buffer.length > MAX_IMAGE_BYTES) {
    return null;
  }

  const mime =
    response.headers.get('content-type') ||
    'image/jpeg';

  const base64 = buffer.toString('base64');

  return {
    url: imageUrl.toString(),
    mime,
    base64,
    dataUrl: `data:${mime};base64,${base64}`
  };
}

function mcpText(note) {
  const comments = note.comments
    .map((comment) => {
      return `${comment.user || '匿名'}：${comment.content}`;
    })
    .join('\n');

  const lines = [
    '以下内容已由服务器从小红书页面抓取，请直接阅读，不要尝试打开原链接。',
    `标题：${note.title || '（空）'}`
  ];

  if (note.author) {
    lines.push(`作者：${note.author}`);
  }

  if (note.desc) {
    lines.push(`正文：${note.desc}`);
  }

  if (comments) {
    lines.push(`评论区：\n${comments}`);
  }

  lines.push(`图片数量：${note.images.length}`);
  lines.push(`原链接：${note.url}`);

  return lines.join('\n');
}

async function handleMcp(req, res) {
  const authorization = req.headers.authorization || '';

  if (!PROXY_API_KEY) {
    return sendJsonRpcError(
      res,
      req.body?.id,
      -32000,
      'PROXY_API_KEY is not configured'
    );
  }

  if (authorization !== `Bearer ${PROXY_API_KEY}`) {
    return sendJsonRpcError(
      res,
      req.body?.id,
      -32001,
      'Invalid API key'
    );
  }

  const {
    id,
    method,
    params = {}
  } = req.body || {};

  if (
    id === undefined &&
    method?.startsWith('notifications/')
  ) {
    return res.sendStatus(202);
  }

  if (method === 'initialize') {
    return sendJsonRpc(res, id, {
      protocolVersion:
        params.protocolVersion ||
        '2025-06-18',
      capabilities: {
        tools: {}
      },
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
      tools: [
        {
          name: 'xhs_parse',
          description:
            '读取小红书分享文本或链接，返回标题、正文、作者、图片和评论。',
          inputSchema: {
            type: 'object',
            properties: {
              url: {
                type: 'string',
                description:
                  '小红书分享文本或链接'
              },
              includeImages: {
                type: 'boolean',
                description:
                  '是否返回图片，默认 true'
              }
            },
            required: ['url']
          }
        }
      ]
    });
  }

  if (method === 'tools/call') {
    if (params.name !== 'xhs_parse') {
      return sendJsonRpcError(
        res,
        id,
        -32602,
        'Unknown tool'
      );
    }

    try {
      const url = params.arguments?.url;

      const note = await parseXhsNote(url);

      if (!note) {
        throw new Error(
          'Invalid Xiaohongshu URL'
        );
      }

      const includeImages =
        params.arguments?.includeImages !== false;

      const content = [
        {
          type: 'text',
          text: mcpText(note)
        }
      ];

      if (includeImages) {
        const imageData = (
          await Promise.all(
            note.images
              .slice(0, 10)
              .map(downloadImageAsData)
          )
        ).filter(Boolean);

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
        structuredContent: {
          note
        }
      });
    } catch (error) {
      return sendJsonRpc(res, id, {
        isError: true,
        content: [
          {
            type: 'text',
            text: `读取小红书失败：${error.message}`
          }
        ]
      });
    }
  }

  return sendJsonRpcError(
    res,
    id,
    -32601,
    `Method not found: ${method}`
  );
}

async function getXhsAiContent(url) {
  const note = await parseXhsNote(url);

  const imageResults = await Promise.all(
    note.images
      .slice(0, MAX_IMAGE_COUNT)
      .map(downloadImageAsData)
  );

  return {
    text: [
      '以下内容已经由服务器成功抓取，请直接阅读，不要打开原链接。',
      `标题：${note.title}`,
      `作者：${note.author}`,
      `正文：${note.desc}`,
      `评论区：${note.comments
        .map((comment) => {
          return `${comment.user}：${comment.content}`;
        })
        .join('；')}`,
      `原链接：${note.url}`
    ].join('\n'),
    images: imageResults
      .filter(Boolean)
      .map((image) => ({
        type: 'image_url',
        image_url: {
          url: image.dataUrl
        }
      }))
  };
}

function parseErrorStatus(message) {
  if (
    message.includes('Invalid') ||
    message.includes('Only Xiaohongshu')
  ) {
    return 400;
  }

  if (
    message.includes('HTTP 401') ||
    message.includes('HTTP 403')
  ) {
    return 502;
  }

  if (
    message.includes('require login') ||
    message.includes('deleted')
  ) {
    return 404;
  }

  return 502;
}

async function handleParse(req, res) {
  try {
    const url =
      req.method === 'GET'
        ? req.query.url
        : req.body.url;

    const note = await parseXhsNote(url);

    if (!note) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid Xiaohongshu URL'
      });
    }

    const includeImages =
      req.method === 'GET'
        ? req.query.includeImages !== 'false'
        : req.body.includeImages !== false;

    const imageData = includeImages
      ? (
          await Promise.all(
            note.images
              .slice(0, MAX_IMAGE_COUNT)
              .map(downloadImageAsData)
          )
        ).filter(Boolean)
      : [];

    res.json({
      ok: true,
      note: {
        ...note,
        imageData
      }
    });
  } catch (error) {
    console.error(
      'Error parsing xhs note:',
      error
    );

    res.status(parseErrorStatus(error.message)).json({
      ok: false,
      error: error.message
    });
  }
}

app.get(
  '/api/parse',
  requireProxyKey,
  handleParse
);

app.post(
  '/api/parse',
  requireProxyKey,
  handleParse
);

app.post('/api/xhs-card', async (req, res) => {
  try {
    const note = await parseXhsNote(
      req.body.url
    );

    if (!note) {
      return res.status(400).json({
        error: 'Invalid Xiaohongshu URL'
      });
    }

    res.json({
      ok: true,
      note
    });
  } catch (error) {
    console.error(
      'Error fetching xhs card:',
      error
    );

    res.status(parseErrorStatus(error.message)).json({
      error: error.message
    });
  }
});

app.post('/api/xhs-images', async (req, res) => {
  try {
    const {
      urls
    } = req.body;

    if (!Array.isArray(urls)) {
      return res.status(400).json({
        error: 'urls must be an array'
      });
    }

    const images = await Promise.all(
      urls
        .slice(0, MAX_IMAGE_COUNT)
        .map(async (url) => {
          const image = await downloadImageAsData(url);

          if (!image) {
            return {
              url,
              error: 'Unable to download image'
            };
          }

          return {
            url: image.url,
            mime: image.mime,
            base64: image.base64
          };
        })
    );

    res.json({
      ok: true,
      images
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message
    });
  }
});

app.post('/mcp', handleMcp);

async function handleAiChat(req, res) {
  try {
    const {
      messages,
      temperature = 0.7,
      stream = false
    } = req.body;

    const provider = getProviderConfig(req.path);

    if (
      !provider.apiKey ||
      !provider.model
    ) {
      return res.status(503).json({
        error: 'AI service is not configured for this provider.'
      });
    }

    if (
      !Array.isArray(messages) ||
      messages.length === 0
    ) {
      return res.status(400).json({
        error: 'messages must be a non-empty array'
      });
    }

    const xhsUrl = extractXhsUrl(messages);

    if (xhsUrl) {
      const xhsContent = await getXhsAiContent(xhsUrl);

      const lastUserMessage = [...messages]
        .reverse()
        .find((message) => {
          return message.role === 'user';
        });

      if (lastUserMessage) {
        const originalContent =
          typeof lastUserMessage.content === 'string'
            ? lastUserMessage.content
            : JSON.stringify(
                lastUserMessage.content
              );

        lastUserMessage.content = [
          {
            type: 'text',
            text: `${xhsContent.text}\n\n用户问题：\n${originalContent}`
          },
          ...xhsContent.images
        ];
      }
    }

    const response = await fetchWithTimeout(
      `${provider.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`
        },
        body: JSON.stringify({
          model: provider.model,
          messages,
          temperature,
          stream
        })
      }
    );

    if (!response.ok) {
      const errorText = await response.text();

      return res.status(502).json({
        error:
          errorText ||
          `AI service returned HTTP ${response.status}`
      });
    }

    if (stream) {
      res.statusCode = response.status;
      res.setHeader(
        'Content-Type',
        response.headers.get('content-type') ||
          'text/event-stream'
      );
      res.setHeader(
        'Cache-Control',
        'no-cache'
      );
      res.setHeader(
        'Connection',
        'keep-alive'
      );

      response.body.pipe(res);
      return;
    }

    const result = await response.json();
    res.json(result);
  } catch (error) {
    console.error(
      'Error calling AI service:',
      error
    );

    res.status(500).json({
      error:
        error.name === 'AbortError'
          ? 'AI request timed out'
          : error.message
    });
  }
}

app.post('/api/chat', handleAiChat);

app.post(
  '/v1/chat/completions',
  requireProxyKey,
  handleAiChat
);

app.post(
  '/v1/deepseek/chat/completions',
  requireProxyKey,
  handleAiChat
);

app.post(
  '/v1/openai/chat/completions',
  requireProxyKey,
  handleAiChat
);

app.get(
  '/v1/models',
  requireProxyKey,
  (req, res) => {
    const provider = getProviderConfig(req.path);

    res.json({
      object: 'list',
      data: provider.model
        ? [
            {
              id: provider.model,
              object: 'model',
              owned_by: 'custom'
            }
          ]
        : []
    });
  }
);

app.get(
  '/v1/deepseek/models',
  requireProxyKey,
  (req, res) => {
    const provider = getProviderConfig(
      '/v1/deepseek'
    );

    res.json({
      object: 'list',
      data: provider.model
        ? [
            {
              id: provider.model,
              object: 'model',
              owned_by: 'deepseek'
            }
          ]
        : []
    });
  }
);

app.get(
  '/v1/openai/models',
  requireProxyKey,
  (req, res) => {
    const provider = getProviderConfig(
      '/v1/openai'
    );

    res.json({
      object: 'list',
      data: provider.model
        ? [
            {
              id: provider.model,
              object: 'model',
              owned_by: 'openai'
            }
          ]
        : []
    });
  }
);

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'XHS Preview Service'
  });
});

app.listen(PORT, () => {
  console.log(
    `Server running on port ${PORT}`
  );
});
