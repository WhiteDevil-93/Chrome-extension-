#!/usr/bin/env node
'use strict';

// Black Hat Space is an optional companion lane, not a replacement for the
// downloader's configured library. Black Arsenal supplies page discovery;
// yt-dlp remains responsible for media bytes and quality selection.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ARSENAL_URL = 'http://127.0.0.1:8377';
const DEFAULT_SPACE_ROOT = '\\\\10.254.46.2\\D\\Blackhate space';
const DEFAULT_TOR_PROXY = 'socks5h://127.0.0.1:9055';
const DEFAULT_AI_URL = 'http://127.0.0.1:18532/v1';
const DEFAULT_AI_MODEL = 'heretic-assessment';

function arsenalUrl() {
  return (process.env.BLACK_ARSENAL_URL || DEFAULT_ARSENAL_URL).replace(/\/+$/, '');
}

function spaceRoot() {
  return process.env.BLACK_HAT_SPACE_ROOT || DEFAULT_SPACE_ROOT;
}

function arsenalHeaders(extra) {
  const headers = { accept: 'application/json', ...(extra || {}) };
  if (process.env.ARSENAL_API_TOKEN) {
    headers['x-arsenal-token'] = process.env.ARSENAL_API_TOKEN;
  }
  return headers;
}

async function arsenalFetch(pathname, options = {}) {
  const response = await fetch(`${arsenalUrl()}${pathname}`, {
    ...options,
    headers: arsenalHeaders(options.headers)
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch (error) {
    throw new Error(`Black Arsenal returned non-JSON (${response.status}): ${text.slice(0, 160)}`);
  }
  if (!response.ok) {
    const detail = body && (body.detail || body.error) || text.slice(0, 160);
    throw new Error(`Black Arsenal ${response.status}: ${detail}`);
  }
  return body;
}

async function status() {
  const health = await arsenalFetch('/healthz');
  const modules = await arsenalFetch('/api/modules');
  const root = spaceRoot();
  return {
    arsenal: health,
    modules,
    spaceRoot: root,
    spaceExists: fs.existsSync(root),
    downloadRoot: path.join(root, 'downloads')
  };
}

function terminalJob(job) {
  return ['done', 'failed', 'cancelled'].includes(job && job.status);
}

async function webmap(target) {
  if (!target) throw new Error('webmap requires a URL');
  const submitted = await arsenalFetch('/api/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      module: 'webmap',
      target,
      authorize: true,
      timeout: 60,
      params: { max_pages: 1, dirs: false }
    })
  });
  const jobId = submitted && submitted.job_id;
  if (!jobId) throw new Error('Black Arsenal did not return a job id');
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const job = await arsenalFetch(`/api/jobs/${jobId}`);
    if (terminalJob(job)) {
      return { jobId, status: job.status, result: job.result || null, error: job.error || null };
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Black Arsenal webmap job ${jobId} did not finish within 90 seconds`);
}

function aiUrl() {
  return (process.env.BLACK_HAT_AI_URL || DEFAULT_AI_URL).replace(/\/+$/, '');
}

function aiModel() {
  return process.env.BLACK_HAT_AI_MODEL || DEFAULT_AI_MODEL;
}

async function aiFetch(pathname, options = {}) {
  const headers = { accept: 'application/json', 'content-type': 'application/json', ...(options.headers || {}) };
  if (process.env.BLACK_HAT_AI_API_KEY) {
    headers.authorization = `Bearer ${process.env.BLACK_HAT_AI_API_KEY}`;
  }
  const response = await fetch(`${aiUrl()}${pathname}`, { ...options, headers });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch (error) {
    throw new Error(`AI endpoint returned non-JSON (${response.status}): ${text.slice(0, 160)}`);
  }
  if (!response.ok) {
    const detail = body && (body.error && (body.error.message || body.error) || body.detail) || text.slice(0, 160);
    throw new Error(`AI endpoint ${response.status}: ${detail}`);
  }
  return body;
}

async function aiAssess(prompt) {
  const maxTokens = Number.parseInt(process.env.BLACK_HAT_AI_MAX_TOKENS || '512', 10) || 512;
  const response = await aiFetch('/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: aiModel(),
      messages: [{ role: 'user', content: String(prompt || '') }],
      max_tokens: maxTokens,
      temperature: 0.3,
      chat_template_kwargs: { enable_thinking: false }
    })
  });
  const choice = response && response.choices && response.choices[0];
  if (!choice || typeof choice.message?.content !== 'string') {
    throw new Error('AI endpoint returned no message content');
  }
  return {
    model: response.model || aiModel(),
    content: choice.message.content,
    finishReason: choice.finish_reason || null,
    usage: response.usage || null
  };
}

function parseAiTitle(content) {
  const line = String(content || '')
    .split(/\r?\n/)
    .map(value => value.trim())
    .find(Boolean) || '';
  return line
    .replace(/^(?:title|filename)\s*:\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
}

async function aiTitle(url) {
  const assessment = await aiAssess(
    `Suggest a short filename title for this media download. Return only the title, ` +
    `without quotes or explanation, at most 80 characters. URL: ${url}`
  );
  return { ...assessment, title: parseAiTitle(assessment.content) };
}

function safeTitle(value) {
  return String(value || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 120);
}

function download(url, title) {
  if (!url) return Promise.reject(new Error('download requires a URL'));
  const outputDir = path.join(spaceRoot(), 'downloads');
  fs.mkdirSync(outputDir, { recursive: true });
  const before = new Set(fs.readdirSync(outputDir));
  const leaf = safeTitle(title) || '%(title)s [%(id)s]';
  const output = path.join(outputDir, `${leaf}.%(ext)s`);
  const proxy = process.env.DOWNLOADER_TOR_PROXY === ''
    ? null
    : (process.env.DOWNLOADER_TOR_PROXY || DEFAULT_TOR_PROXY);
  const args = [
    '-f', 'bestvideo+bestaudio/best',
    '--no-playlist',
    '--output', output,
    url
  ];
  if (proxy) args.splice(args.length - 1, 0, '--proxy', proxy);
  const executable = process.env.ABLIERATED_YTDLP_PATH || 'yt-dlp';
  return new Promise((resolve, reject) => {
    const shell = process.platform === 'win32' && /\.cmd$/i.test(executable);
    const child = spawn(executable, shell
      ? args.map(argument => `"${String(argument).replace(/"/g, '""')}"`)
      : args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        reject(new Error(`yt-dlp exited ${code}: ${stderr.slice(-500)}`));
        return;
      }
      const files = fs.readdirSync(outputDir)
        .filter(name => !before.has(name))
        .map(name => path.join(outputDir, name));
      resolve({ success: true, outputDir, files, quality: 'bestvideo+bestaudio/best' });
    });
  });
}

async function aiDownload(url, title) {
  // The deterministic path wins. AI is a fallback facilitator, not a second
  // authority over the filename, media bytes, or quality selection.
  try {
    const result = await download(url, title);
    return {
      ...result,
      ai: { model: null, title: null, response: null, error: null, used: false }
    };
  } catch (downloadError) {
    let ai = null;
    try {
      ai = await aiTitle(url);
    } catch (error) {
      ai = { error: error.message };
    }
    const generated = ai && ai.title ? safeTitle(ai.title) : '';
    if (!generated) {
      throw new Error(`${downloadError.message}; AI fallback unavailable: ${ai.error || 'no title'}`);
    }
    const result = await download(url, generated);
    return {
      ...result,
      ai: {
        model: ai.model || aiModel(),
        title: generated,
        response: ai.content || null,
        error: ai.error || null,
        used: true,
        fallbackFrom: downloadError.message
      }
    };
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === 'status') return status();
  if (command === 'webmap') return webmap(args[0]);
  if (command === 'download') return download(args[0], args[1]);
  if (command === 'ai') return aiAssess(args.join(' ') || 'Assess the Black Hat Space downloader lane.');
  if (command === 'ai-download') return aiDownload(args[0], args[1]);
  throw new Error('usage: black-hat-space status | webmap <url> | download <url> [title] | ai <prompt> | ai-download <url> [title]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
}

export { aiAssess, aiDownload, aiTitle, arsenalFetch, download, parseAiTitle, safeTitle, status, terminalJob, webmap };
