import fs from 'node:fs';
import path from 'node:path';

// 虚构的混合资料，供人工导入和字节级回归。音频仅含合成的短测试信号。
function soundCheck() {
  const rate = 8000;
  const pcm = Buffer.alloc(rate * 2);
  for (let i = 0; i < rate; i++) {
    const envelope = Math.sin(Math.PI * i / rate) ** 2;
    pcm.writeInt16LE(Math.round(2600 * envelope * Math.sin(i * 2 * Math.PI * 440 / rate)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function mixedOriginals() {
  return new Map([
    ['河湾手记.txt', Buffer.from('2026-12-31　虚构观测站\r\n北岸蓝色标尺留在第一层台阶。\r\n')],
    ['试音信号.wav', soundCheck()],
    ['色点样张.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')],
    ['器材清单.rtf', Buffer.from('{\\rtf1\\ansi\\deff0 Synthetic field kit - 2026-12-31\\par Blue ruler, notebook and recorder.}')],
  ]);
}

export function writeOriginalExamples(root) {
  const destination = path.join(root, '示例文件', '2026-12-31');
  const revisions = path.join(destination, '修订');
  fs.mkdirSync(revisions, { recursive: true });
  for (const [name, contents] of mixedOriginals()) {
    fs.writeFileSync(path.join(destination, name), contents, { flag: 'wx' });
  }
  fs.writeFileSync(path.join(revisions, '河湾手记.txt'),
    '2026-12-31　虚构观测站\r\n更正：蓝色标尺位于北岸第二层台阶。\r\n', { flag: 'wx' });
  return destination;
}
