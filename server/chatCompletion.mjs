export class ChatCompletionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChatCompletionError';
  }
}

const invalidMessage = '模型没有返回可读取的正文，请确认接口支持 Chat Completions 或缩短输入后重试。';
const truncatedMessage = '模型输出被截断，请缩短输入或分批重试。';
const interruptedMessage = '模型回复流提前结束，请重试或分批处理。';
const providerMessage = '模型接口返回了错误响应，请检查接口配置后重试。';
const streamPrefixes = ['data:', 'event:', 'id:', 'retry:', ':'];
const thinkOpen = '<think>';
const thinkClose = '</think>';

export function createChatDecoder(contentType) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const advertisedStream = /^\s*text\/event-stream(?:\s*;|\s*$)/i.test(contentType ?? '');
  let mode;
  let unclassified = '';
  let jsonBody = '';
  let partialLine = '';
  let eventLines = [];
  let eventError = false;
  let previousCR = false;
  let stopped = false;
  let done = false;
  let finished = false;
  let failure;

  let output = '';
  let prefix = '';
  let thought = false;
  let strippedThought = false;
  let answerStarted = false;

  function fail(message) {
    failure = new ChatCompletionError(message);
    throw failure;
  }

  function parseEnvelope(text) {
    let envelope;
    try {
      envelope = JSON.parse(text);
    } catch {
      fail(invalidMessage);
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) fail(invalidMessage);
    if (envelope.error != null) fail(providerMessage);
    return envelope;
  }

  function addText(text) {
    if (typeof text !== 'string' || !text) return;
    if (answerStarted) {
      output += text;
      return;
    }

    prefix += text;
    while (true) {
      if (thought) {
        const closing = prefix.toLowerCase().indexOf(thinkClose);
        if (closing < 0) {
          prefix = prefix.slice(-(thinkClose.length - 1));
          return;
        }
        prefix = prefix.slice(closing + thinkClose.length);
        thought = false;
      }

      const trimmed = prefix.trimStart();
      const start = trimmed.slice(0, thinkOpen.length).toLowerCase();
      if (start === thinkOpen) {
        prefix = trimmed.slice(thinkOpen.length);
        thought = true;
        strippedThought = true;
      } else if (thinkOpen.startsWith(start)) {
        if (strippedThought) prefix = trimmed;
        return;
      } else {
        answerStarted = true;
        output = strippedThought ? trimmed : prefix;
        prefix = '';
        return;
      }
    }
  }

  function checkFinishReason(reason) {
    if (reason === 'length') fail(truncatedMessage);
    if (reason === 'stop') stopped = true;
  }

  function dispatchEvent() {
    if (eventError) fail(providerMessage);
    const data = eventLines.join('\n');
    eventLines = [];
    if (!data.trim()) return;

    const envelope = parseEnvelope(data);
    const choices = Array.isArray(envelope.choices) ? envelope.choices : [];
    const choice = choices.find(item => item?.index === 0) ??
      (choices[0]?.index === undefined ? choices[0] : undefined);
    checkFinishReason(choice?.finish_reason);
    addText(choice?.delta?.content);
  }

  function readEventLine(line) {
    if (!line.trim()) {
      dispatchEvent();
      return;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') eventError = value === 'error';
    if (field !== 'data') return;
    if (value.trim() === '[DONE]') {
      dispatchEvent();
      done = true;
    } else {
      eventLines.push(value);
    }
  }

  function consumeStream(text) {
    if (!text) return;
    if (previousCR && text.startsWith('\n')) text = text.slice(1);
    previousCR = false;
    const separators = /\r\n?|\n/g;
    let offset = 0;
    for (let match = separators.exec(text); match && !done; match = separators.exec(text)) {
      readEventLine(partialLine + text.slice(offset, match.index));
      partialLine = '';
      offset = separators.lastIndex;
      previousCR = match[0] === '\r' && offset === text.length;
    }
    if (!done) partialLine += text.slice(offset);
  }

  function classify(text) {
    unclassified += text;
    const start = unclassified.trimStart();
    if (!start) {
      unclassified = '';
      return '';
    }
    if (start[0] === '{' || start[0] === '[') mode = 'json';
    else if (advertisedStream || streamPrefixes.some(prefix => start.startsWith(prefix))) mode = 'stream';
    else if (streamPrefixes.some(prefix => prefix.startsWith(start))) return '';
    else mode = 'json';

    const pending = unclassified;
    unclassified = '';
    return pending;
  }

  function consume(text) {
    const next = mode ? text : classify(text);
    if (mode === 'stream') consumeStream(next);
    else if (mode === 'json') jsonBody += next;
  }

  function decode(buffer, stream) {
    try {
      return decoder.decode(buffer, { stream });
    } catch {
      fail(invalidMessage);
    }
  }

  return {
    push(buffer) {
      if (failure) throw failure;
      if (!done) consume(decode(buffer, true));
    },
    finish() {
      if (failure) throw failure;
      if (finished) return output;
      if (!done) consume(decode(undefined, false));

      if (mode === 'stream') {
        if (partialLine) readEventLine(partialLine);
        dispatchEvent();
        if (!done && !stopped) fail(interruptedMessage);
      } else {
        const { choices } = parseEnvelope(jsonBody);
        const choice = Array.isArray(choices) ? choices[0] : undefined;
        checkFinishReason(choice?.finish_reason);
        addText(choice?.message?.content);
      }
      if (!output.trim()) fail(invalidMessage);

      done = true;
      finished = true;
      return output;
    },
    get done() { return done; },
    get receivedChars() { return output.length; },
  };
}
