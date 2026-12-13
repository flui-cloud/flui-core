import axios from 'axios';
import * as https from 'node:https';
import { Json, isRecord } from './mcp-types';

export interface UpstreamAnswer {
  status: number;
  contentType: string;
  text: string;
}

export type UpstreamPost = (
  url: string,
  headers: Record<string, string>,
  body: string,
) => Promise<UpstreamAnswer>;

const unverified = new https.Agent({ rejectUnauthorized: false });

export const axiosPost: UpstreamPost = async (url, headers, body) => {
  const res = await axios.post(url, body, {
    headers,
    timeout: 120_000,
    httpsAgent: unverified,
    responseType: 'text',
    transformResponse: (data) => data,
    validateStatus: () => true,
  });
  return {
    status: res.status,
    contentType: String(res.headers['content-type'] ?? ''),
    text: typeof res.data === 'string' ? res.data : JSON.stringify(res.data),
  };
};

export function sseFrames(text: string): string[] {
  const frames: string[] = [];
  let data: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      data.push(line.slice(5).replace(/^ /, ''));
    } else if (!line.trim() && data.length) {
      frames.push(data.join('\n'));
      data = [];
    }
  }
  if (data.length) frames.push(data.join('\n'));
  return frames;
}

function messagesIn(frame: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(frame);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

export function rpcReply(answer: UpstreamAnswer, id: number): Json | null {
  const frames = answer.contentType.includes('text/event-stream')
    ? sseFrames(answer.text)
    : [answer.text];
  let last: Json | null = null;
  for (const message of frames.flatMap(messagesIn)) {
    if (!isRecord(message) || !('result' in message || 'error' in message)) {
      continue;
    }
    if (message.id === id) return message;
    last = message;
  }
  return last;
}

export function httpMessage(answer: UpstreamAnswer): string {
  try {
    const body = JSON.parse(answer.text);
    if (isRecord(body) && typeof body.message === 'string') {
      return `${body.message} (HTTP ${answer.status})`;
    }
  } catch {
    return `HTTP ${answer.status}`;
  }
  return `HTTP ${answer.status}`;
}
