const express = require('express');
const fetch = require('node-fetch');

const app = express();
const PORT = process.env.PORT || 3000;

const PROXY_API_KEY = process.env.PROXY_API_KEY || '';
const REQUEST_TIMEOUT = 15000;
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const XHS_HOSTS = new Set([
  'xhslink.cn',
  'xhslink.com',
  'xiaohongshu.com',
  'www.xiaohongshu.com',
  'rednote.com',
  'www.rednote.com'
]);

app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});

function getProvider(pathname) {
  if (pathname.startsWith('/v1/openai')) {
    return {
      baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
      apiKey: process.env.OPENAI_API_KEY || '',
      model: process.env.OPENAI_MODEL || ''
    };
  }

  return {
    baseUrl: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, ''),
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-flash'
  };
}

function requireProxyKey(req, res, next) {
  if (!PROXY_API_KEY) {
    return res.status(503).json({
      error: 'PROXY_API_KEY is not configured'
    });
  }

  if (req.headers.authorization !== `Bearer ${PROXY_API_KEY}`) {
    return res.status(401).json({
      error: 'Invalid API key'
    });
  }

  next();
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

    return ['http:', 'https:'].includes(url.protocol)
      ? url
      : null;
  } catch {
    return null;
  }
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

function extractXhsUrl(text) {
  if (typeof text !== 'string') {
    return null;
  }

  const matches = text.match(
    /https?:\/\/(?:[\w-]+\.)?(?:xhslink\.cn|xhslink\.com|xiaohongshu\.com|rednote\.com)(?:\/[^\s"'<>]*)?/gi
  );

  if (!matches || matches.length === 0) {
    return null;
  }

  return matches[matches.length - 1]
    .replace(/[),.，。！？；：】）》]+$/, '');
}

function extractLatestMessageUrl(messages) {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') {
      continue;
    }

    const text =
      typeof message.content === 'string'
        ? message.content
        : JSON.stringify(message.content || '');

    const url = extractXhsUrl(text);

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

async function request(url, options = {}) {
  const controller = new AbortController();

  const timer = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT);

  try {
    return await fetch(url, {
      redirect: 'follow',
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

function readInitialState(html) {
  const match = /window\.__INITIAL_STATE__\s*=\s*/.exec(html);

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
        return JSON.parse(html.slice(firstBrace, i + 1));
      }
    }
  }

  return null;
}

function readMeta(html, name) {
  const safeName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const match = html.match(
    new RegExp(
      `<meta[^>]+(?:name|property)=["']${safeName}["'][^>]+content=["']([^"']*)["']`,
      'i'
    )
  );

  return match?.[1] || '';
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

  return candidates.find(Array.isArray) || [];
}

async function parseXhs(urlOrText) {
  const cleanUrl = extractXhsUrl(urlOrText) || urlOrText;
  const inputUrl = normalizeUrl(cleanUrl);

  if (!inputUrl || !isAllowedXhsHost(inputUrl.hostname)) {
    throw new Error('Only Xiaohongshu URLs are supported');
  }

  const response = await request(inputUrl.toString(), {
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
  });

  if (!response.ok) {
    throw new Error(`Xiaohongshu returned HTTP ${response.status}`);
  }

  const html = await response.text();
  const metaUrl = readMeta(html, 'og:url');

  const finalUrl =
    normalizeUrl(metaUrl) ||
    normalizeUrl(response.url) ||
    inputUrl;

  if (!isAllowedXhsHost(finalUrl.hostname)) {
    throw new Error('Redirected to an unsupported host');
  }

  const noteId =
    extractNoteId(finalUrl.toString()) ||
    extractNoteId(inputUrl.toString());

  let state = null;

  try {
    state = readInitialState(html);
  } catch (error) {
    console.error('Cannot parse initial state:', error.message);
  }

  let data =
    state?.noteData?.data?.noteData ||
    state?.noteData?.normalNotePreloadData ||
    state?.noteData?.data?.note ||
    state?.note?.data?.note ||
    state?.note?.noteData ||
    state?.noteData;

  if (!data) {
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
      data = {
        title,
        desc,
        user: {},
        imageList: image ? [{ url: image }] : [],
        comments: []
      };
    }
  }

  if (!data) {
    throw new Error(
      'Cannot find note data. The note may require login or may be unavailable.'
    );
  }

  const images = [
    ...(data.imageList || []),
    ...(data.images || [])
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

  const comments = findComments(data, state)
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
    url: finalUrl.toString(),
    noteId,
    title: data.title || '',
    author:
      data.user?.nickname ||
      data.author?.nickname ||
      data.author ||
      '',
    desc:
      data.desc ||
      data.description ||
      data.noteDesc ||
      data.content ||
      '',
    images,
    imageCount: images.length,
    likedCount: data.likedCount || data.liked_count || 0,
    commentCount: data.commentCount || data.comment_count || 0,
    collectedCount:
      data.collectedCount ||
      data.collected_count ||
      0,
    comments
  };
}

async function downloadImage(url) {
  const imageUrl = normalizeUrl(url);

  if (!imageUrl || !isAllowedXhsHost(imageUrl.hostname)) {
    return null;
  }

  const response = await request(imageUrl.toString(), {
    headers: {
      Referer: 'https://www.xiaohongshu.com/',
      Origin: 'https://www.xiaohongshu.com',
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    }
  });

  if (!response.ok) {
    return null;
  }

  const size = Number(response.headers.get('content-length'));

  if (Number.isFinite(size) && size > MAX_IMAGE_BYTES) {
    return null;
  }

  const buffer = await response.buffer();

  if (buffer.length > MAX_IMAGE_BYTES) {
    return null;
  }

  const mime =
    response.headers.get('content-type') || 'image/jpeg';

  const base64 = buffer.toString('base64');

  return {
    url: imageUrl.toString(),
    mime,
    base64,
    dataUrl: `data:${mime};base64,${base64}`
  };
}

function noteText(note) {
  const comments = note.comments
    .map((comment) => {
      return `${comment.user || '匿名'}：${comment.content}`;
    })
    .join('\n');

  const result = [
    '以下内容已由服务器抓取，请直接阅读，不要尝试打开原链接。',
    `标题：${note.title || '（空）'}`
  ];

  if (note.author) {
    result.push(`作者：${note.author}`);
  }

  if (note.desc) {
    result.push(`正文：${note.desc}`);
  }

  if (comments) {
    result.push(`评论区：\n${comments}`);
  }

  result.push(`图片数量：${note.images.length}`);
  result.push(`原链接：${note.url}`);

  return result.join('\n');
}

function jsonRpc(res, id, result) {
  res.json({
    jsonrpc: '2.0',
    id,
    result
  });
}

function jsonRpcError(res, id, code, message) {
  res.status(200).json({
    jsonrpc: '2.0',
    id: id ?? null,
    error: {
      code,
      message
    }
  });
}

async function mcpHandler(req, res) {
  const auth = req.headers.authorization || '';

  if (!PROXY_API_KEY) {
    return jsonRpcError(
      res,
      req.body?.id,
      -32000,
      'PROXY_API_KEY is not configured'
    );
  }

  if (auth !== `Bearer ${PROXY_API_KEY}`) {
    return jsonRpcError(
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
    return jsonRpc(res, id, {
      protocolVersion: params.protocolVersion || '2025-06-18',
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
    return jsonRpc(res, id, {});
  }

  if (method === 'tools/list') {
    return jsonRpc(res, id, {
      tools: [
        {
          name: 'xhs_parse',
          description:
            '解析小红书分享文本或链接，返回标题、正文、作者、图片和评论。',
          inputSchema: {
            type: 'object',
            properties: {
              url: {
                type: 'string',
                description: '小红书分享文本或链接'
              },
              includeImages: {
                type: 'boolean',
                description: '是否返回图片，默认 true'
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
      return jsonRpcError(
        res,
        id,
        -32602,
        'Unknown tool'
      );
    }

    try {
      const note = await parseXhs(
        params.arguments?.url
      );

      const content = [
        {
          type: 'text',
          text: noteText(note)
        }
      ];

      if (params.arguments?.includeImages !== false) {
        const images = (
          await Promise.all(
            note.images
              .slice(0, 10)
              .map(downloadImage)
          )
        ).filter(Boolean);

        for (const image of images) {
          content.push({
            type: 'image',
            data: image.base64,
            mimeType: image.mime
          });
        }
      }

      return jsonRpc(res, id, {
        content,
        structuredContent: {
          note
        }
      });
    } catch (error) {
      return jsonRpc(res, id, {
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

  return jsonRpcError(
    res,
    id,
    -32601,
    `Method not found: ${method}`
  );
}

async function parseHandler(req, res) {
  try {
    const url =
      req.method === 'GET'
        ? req.query.url
        : req.body.url;

    const note = await parseXhs(url);
    const includeImages =
      req.method === 'GET'
        ? req.query.includeImages !== 'false'
        : req.body.includeImages !== false;

    const imageData = includeImages
      ? (
          await Promise.all(
            note.images
              .slice(0, MAX_IMAGES)
              .map(downloadImage)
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
    res.status(502).json({
      ok: false,
      error: error.message
    });
  }
}

async function xhsCardHandler(req, res) {
  try {
    const note = await parseXhs(req.body.url);

    res.json({
      ok: true,
      note
    });
  } catch (error) {
    res.status(502).json({
      ok: false,
      error: error.message
    });
  }
}

async function xhsImagesHandler(req, res) {
  try {
    const urls = req.body.urls;

    if (!Array.isArray(urls)) {
      return res.status(400).json({
        error: 'urls must be an array'
      });
    }

    const images = await Promise.all(
      urls.slice(0, MAX_IMAGES).map(async (url) => {
        const image = await downloadImage(url);

        return image
          ? {
              url: image.url,
              mime: image.mime,
              base64: image.base64
            }
          : {
              url,
              error: 'Unable to download image'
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
}

async function aiChatHandler(req, res) {
  try {
    const provider = getProvider(req.path);
    const messages = req.body.messages;
    const temperature = req.body.temperature ?? 0.7;
    const stream = req.body.stream === true;

    if (!provider.apiKey || !provider.model) {
      return res.status(503).json({
        error: 'AI service is not configured'
      });
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: 'messages must be a non-empty array'
      });
    }

    const xhsUrl = extractLatestMessageUrl(messages);

    if (xhsUrl) {
      const note = await parseXhs(xhsUrl);
      const images = (
        await Promise.all(
          note.images
            .slice(0, MAX_IMAGES)
            .map(downloadImage)
        )
      ).filter(Boolean);

      const comments = note.comments
        .map((comment) => {
          return `${comment.user || '匿名'}：${comment.content}`;
        })
        .join('\n');

      const lastUserMessage = [...messages]
        .reverse()
        .find((message) => message.role === 'user');

      if (lastUserMessage) {
        const question =
          typeof lastUserMessage.content === 'string'
            ? lastUserMessage.content
            : JSON.stringify(lastUserMessage.content);

        lastUserMessage.content = [
          {
            type: 'text',
            text: [
              '以下内容已由服务器抓取，请直接阅读，不要打开原链接。',
              `标题：${note.title}`,
              `作者：${note.author}`,
              `正文：${note.desc}`,
              `评论区：${comments}`,
              `原链接：${note.url}`,
              '',
              `用户问题：${question}`
            ].join('\n')
          },
          ...images.map((image) => ({
            type: 'image_url',
            image_url: {
              url: image.dataUrl
            }
          }))
        ];
      }
    }

    const response = await request(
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
      return res.status(502).json({
        error: await response.text()
      });
    }

    if (stream) {
      res.status(response.status);
      res.setHeader(
        'Content-Type',
        response.headers.get('content-type') || 'text/event-stream'
      );
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      response.body.pipe(res);
      return;
    }

    res.json(await response.json());
  } catch (error) {
    res.status(500).json({
      error:
        error.name === 'AbortError'
          ? 'Request timed out'
          : error.message
    });
  }
}

app.get('/api/parse', requireProxyKey, parseHandler);
app.post('/api/parse', requireProxyKey, parseHandler);
app.post('/api/xhs-card', xhsCardHandler);
app.post('/api/xhs-images', xhsImagesHandler);

app.post('/mcp', mcpHandler);

app.post('/api/chat', aiChatHandler);
app.post('/v1/chat/completions', requireProxyKey, aiChatHandler);
app.post('/v1/deepseek/chat/completions', requireProxyKey, aiChatHandler);
app.post('/v1/openai/chat/completions', requireProxyKey, aiChatHandler);

app.get('/v1/models', requireProxyKey, (req, res) => {
  const provider = getProvider(req.path);

  res.json({
    object: 'list',
    data: provider.model
      ? [{ id: provider.model, object: 'model', owned_by: 'custom' }]
      : []
  });
});

app.get('/v1/deepseek/models', requireProxyKey, (req, res) => {
  const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

  res.json({
    object: 'list',
    data: [
      {
        id: model,
        object: 'model',
        owned_by: 'deepseek'
      }
    ]
  });
});

app.get('/v1/openai/models', requireProxyKey, (req, res) => {
  const model = process.env.OPENAI_MODEL || '';

  res.json({
    object: 'list',
    data: [
      {
        id: model,
        object: 'model',
        owned_by: 'openai'
      }
    ]
  });
});

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'XHS Preview Service'
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
