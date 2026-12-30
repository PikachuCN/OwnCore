// Web Crypto 需要整件缓冲。每次只在独立线程中读取一份限额内的文件，
// 停止时直接终止该线程，主界面无需等待读取或计算完成。
self.onmessage = async ({ data: file }: MessageEvent<File>) => {
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    self.postMessage(Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''));
  } catch {
    self.postMessage(null);
  }
};
