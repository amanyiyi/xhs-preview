const express = require('express');
const fetch = require('node-fetch');

const app = express();
const PORT = process.env.PORT || 3000;

const PROXY_API_KEY = process.env.PROXY_API_KEY || '';
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const REQUEST_TIMEOUT = 15000;

app.use(express.json({ limit: '1mb' }));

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
      baseUrl: (process.env.OPENAI_BASE_URL || '').replace(/\/$/, ''),
      apiKey: process.env.OPENAI_API_KEY || '',
      model: process.env.OPENAI_MODEL || ''
    };
  }

  return {
    baseUrl: (process.env.DEEPSEEK_BASE_URL || '').replace(/\/$/, ''),
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    model: process.env.DEEPSEEK_MODEL || ''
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
    const url = new URL(value.trim());

    if (!['http:', 'https:'].includes(url.protocol)) {
      return null;
    }

    return url;
  } catch {
    return null;
  }
}

function isXhsHost(hostname) {
  const host = hostname.toLowerCase();

  return (
    host === 'xhslink.cn' ||
    host === 'xhslink.com' ||
    host === 'xiaohongshu.com' ||
    host === 'www.xiaohongshu.com' ||
    host.endsWith('.xiaohongshu.com') ||
    host.endsWith('.xhscdn.com')
  );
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

function findXhsUrl(messages) {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') {
      continue;
    }

    const text =
      typeof message.content === 'string'
        ? message.content
        : JSON.stringify(message.content || '');

    const matches = text.match(
      /https?:\/\/(?:xhslink\.cn|xhslink\.com|(?:www\.)?xiaohongshu\.com)\/[^\s"'<>]+/gi
    );

    if (matches && matches.length > 0) {
      return matches[matches.length - 1]
        .replace(/[),.，。！？；：]+$/, '');
    }
  }

  return null;
}

function readInitialState(html) {
  const match = html.match(
    /window\.__INITIAL_STATE__\s*=\s*/
  );

  if (!match || match.index === undefined) {
    return null;
  }

  const jsonStart = match.index + match[0].length;
  const scriptEnd = html.indexOf('</script>', jsonStart);

  if (scriptEnd < 0) {
    return null;
  }

  let jsonText = html
    .slice(jsonStart, scriptEnd)
    .trim();

  if (jsonText.endsWith(';')) {
    jsonText = jsonText.slice(0, -1);
  }

  try {
    return JSON.parse(jsonText);
  } catch (error) {
    console.error('Cannot parse XHS state:', error.message);
    return null;
  }
}

function readMeta(html, key) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];

  for (const tag of tags) {
    const hasName = new RegExp(
      `(?:name|property)=["']${key}["']`,
      'i'
    ).test(tag);

    if (!hasName) {
      continue;
    }

    const content = tag.match(
      /content=["']([^"']*)["']/i
    );

    if (content) {
      return content[1];
    }
  }

  return '';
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

async function parseXhs(url) {
  const inputUrl = normalizeUrl(url);

  if (!inputUrl || !isXhsHost(inputUrl.hostname)) {
    throw new Error('Only Xiaohongshu URLs are supported');
  }

  const response = await request(inputUrl.toString(), {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache'
    }
  });

  if (!response.ok) {
    throw new Error(
      `Xiaohongshu returned HTTP ${response.status}`
    );
  }

  const html = await response.text();

  const pageUrl = readMeta(html, 'og:url');

  const candidateUrl =
    normalizeUrl(pageUrl) ||
    normalizeUrl(response.url);

  const finalUrl =
    candidateUrl && isXhsHost(candidateUrl.hostname)
      ? candidateUrl
      : inputUrl;

  const state = readInitialState(html);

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

  const images =
    data.imageList
      ?.map((image) => {
        return image.url || image.infoList?.[0]?.url;
      })
      .filter(Boolean) || [];

  const rawComments = findComments(data, state);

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
    url: finalUrl.toString(),
    title: data.title || '',
    author:
      data.user?.nickname ||
      data.user?.name ||
      '',
    desc:
      data.desc ||
      data.description ||
      data.noteDesc ||
      data.content ||
      '',
    images,
    imageCount: images.length,
    likedCount: data.likedCount || 0,
    commentCount: data.commentCount || 0,
    collectedCount: data.collectedCount || 0,
    comments
  };
}

async function imageToBase64(url) {
  const imageUrl = normalizeUrl(url);

  if (!imageUrl || !isXhsHost(imageUrl.hostname)) {
    return null;
  }

  const response = await request(imageUrl.toString(), {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    }
  });

  if (!response.ok) {
    return null;
  }

  const contentLength = Number(
    response.headers.get('content-length')
  );

  if (contentLength > MAX_IMAGE_BYTES) {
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

async function buildXhsMessage(url, question) {
  const note = await parseXhs(url);

  const images = await Promise.all(
    note.images
      .slice(0, MAX_IMAGES)
      .map(imageToBase64)
  );

  const imageBlocks = images
    .filter(Boolean)
    .map((image) => ({
      type: 'image_url',
      image_url: {
        url: image.dataUrl
      }
    }));

  const commentText = note.comments
    .map((comment) => {
      return `${comment.user || '匿名'}: ${comment.content}`;
    })
    .join('\n');

  const text = [
    '重要说明：下面的内容已经由服务器成功抓取并提供给你。',
    '你不需要打开原链接，也不要说自己无法访问链接。',
    '请直接根据下面的标题、正文、图片和评论回答用户问题。',
    '如果正文有内容，必须承认你已经收到了正文。',
    '如果作者或评论为空，只说明该字段没有抓取到，不要否认已经收到其他内容。',
    '',
    `标题：${note.title}`,
    `作者：${note.author || '未抓取到'}`,
    `正文：${note.desc || '未抓取到'}`,
    `评论区内容：${commentText || '暂时没有抓取到评论'}`,
    `原链接：${note.url}`,
    '',
    `用户问题：${question}`
  ].join('\n');

  return [
    {
      type: 'text',
      text
    },
    ...imageBlocks
  ];
}

function mcpText(note) {
  const comments = note.comments
    .map((comment) => {
      return `${comment.user || '匿名'}：${comment.content}`;
    })
    .join('\n');

  return [
    '以下是服务器已经抓取的小红书笔记内容，请直接阅读，不要尝试打开原链接。',
    `标题：${note.title}`,
    `作者：${note.author || '未抓取到'}`,
    `正文：${note.desc || '未抓取到'}`,
    `评论区：${comments || '未抓取到评论'}`,
    `图片数量：${note.images.length}`,
    `原链接：${note.url}`
  ].join('\n');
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
        params.protocolVersion || '2025-06-18',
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
            '读取小红书链接的标题、正文、作者、图片和评论。把用户分享的小红书链接传给 url。',
          inputSchema: {
            type: 'object',
            properties: {
              url: {
                type: 'string',
                description:
                  '小红书链接，例如 https://xhslink.cn/o/xxxx'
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
      const note = await parseXhs(url);

      if (!note) {
        throw new Error('Invalid Xiaohongshu URL');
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
        const imageData =
          (
            await Promise.all(
              note.images
                .slice(0, 10)
                .map(imageToBase64)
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

async function chatHandler(req, res) {
  try {
    const provider = getProvider(req.path);
    const messages = req.body.messages;
    const temperature = req.body.temperature ?? 0.7;
    const stream = req.body.stream === true;

    if (
      !provider.baseUrl ||
      !provider.apiKey ||
      !provider.model
    ) {
      return res.status(503).json({
        error: 'AI provider is not configured'
      });
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: 'messages must be a non-empty array'
      });
    }

    const xhsUrl = findXhsUrl(messages);

    if (xhsUrl) {
      const lastUserMessage = [...messages]
        .reverse()
        .find((message) => message.role === 'user');

      if (lastUserMessage) {
        const question =
          typeof lastUserMessage.content === 'string'
            ? lastUserMessage.content
            : JSON.stringify(lastUserMessage.content);

        lastUserMessage.content =
          await buildXhsMessage(
            xhsUrl,
            question
          );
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

      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      response.body.pipe(res);
      return;
    }

    const result = await response.json();

    res.json(result);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
        error.name === 'AbortError'
          ? 'Request timed out'
          : error.message
    });
  }
}

async function parseHandler(req, res) {
  try {
    const url =
      req.method === 'GET'
        ? req.query.url
        : req.body.url;

    const note = await parseXhs(url);

    const imageData = (
      await Promise.all(
        note.images
          .slice(0, MAX_IMAGES)
          .map(imageToBase64)
      )
    ).filter(Boolean);

    res.json({
      ok: true,
      note,
      imageData
    });
  } catch (error) {
    res.status(502).json({
      ok: false,
      error: error.message
    });
  }
}

app.get('/api/parse', requireProxyKey, parseHandler);
app.post('/api/parse', requireProxyKey, parseHandler);

app.post('/api/xhs-card', async (req, res) => {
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
});

app.post('/api/xhs-images', async (req, res) => {
  try {
    const { urls } = req.body;

    if (!Array.isArray(urls)) {
      return res.status(400).json({
        error: 'urls must be an array'
      });
    }

    const images = await Promise.all(
      urls.slice(0, MAX_IMAGES).map(async (url) => {
        const image = await imageToBase64(url);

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

app.post(
  '/v1/deepseek/chat/completions',
  requireProxyKey,
  chatHandler
);

app.post(
  '/v1/openai/chat/completions',
  requireProxyKey,
  chatHandler
);

app.get(
  '/v1/deepseek/models',
  requireProxyKey,
  (req, res) => {
    res.json({
      object: 'list',
      data: [
        {
          id: process.env.DEEPSEEK_MODEL || '',
          object: 'model',
          owned_by: 'custom'
        }
      ]
    });
  }
);

app.get(
  '/v1/openai/models',
  requireProxyKey,
  (req, res) => {
    res.json({
      object: 'list',
      data: [
        {
          id: process.env.OPENAI_MODEL || '',
          object: 'model',
          owned_by: 'custom'
        }
      ]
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
  console.log(`Server running on port ${PORT}`);
});
