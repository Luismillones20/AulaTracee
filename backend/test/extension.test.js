import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (f) => fs.readFileSync(new URL(`../../extension/${f}`, import.meta.url), 'utf-8');

test('el parser lee VTT y SRT', () => {
  const window = {};
  vm.runInNewContext(read('transcriptParser.js'), { window });
  const parse = window.AulaTraceTranscript.parseSubtitleFile;
  const vtt = parse('WEBVTT\n\n00:01:05.000 --> 00:01:09.500\n<i>Hola</i> clase\n');
  const srt = parse('1\n00:00:02,000 --> 00:00:04,000\nUno\n');
  assert.deepEqual([vtt[0].start_sec, vtt[0].end_sec, vtt[0].content], [65, 69, 'Hola clase']);
  assert.deepEqual([srt[0].start_sec, srt[0].content], [2, 'Uno']);
});

test('no se graba audio de YouTube', async () => {
  const on = { addListener() {} };
  let requested = 0;
  const chrome = {
    sidePanel: { setPanelBehavior: async () => {} },
    contextMenus: { create() {}, onClicked: on },
    runtime: { onInstalled: on, onStartup: on, onMessage: on },
    action: { onClicked: on },
    commands: { onCommand: on },
    tabCapture: { getMediaStreamId() { requested++; } },
  };
  const ctx = vm.createContext({ chrome, console });
  vm.runInContext(read('background.js'), ctx);
  for (const url of ['https://www.youtube.com/watch?v=x', 'https://youtu.be/x', 'https://m.youtube.com/watch?v=x']) {
    await assert.rejects(ctx.beginTabAudioCapture(1, { url }), /YouTube/);
  }
  assert.equal(requested, 0);
  ctx.beginTabAudioCapture(1, { url: 'https://zoom.us/rec/1' });
  assert.equal(requested, 1);
});

test('el panel no define la misma función dos veces', () => {
  const names = [...read('sidepanel.js').matchAll(/^(?:async )?function (\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
});
