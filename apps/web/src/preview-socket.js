// Try the forwarded console port first. A local station can still serve the job directly.
export function openPreviewSocket(jobId, { onOpen, onMessage, onClose }) {
  const query = `/preview?jobId=${encodeURIComponent(jobId)}`;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const urls = [`${protocol}//${location.host}/api/v1/local-agent${query}`];
  if (location.hostname === "localhost") urls.push(`ws://localhost:4174${query}`);
  urls.push(`ws://127.0.0.1:4174${query}`);
  let socket;
  let disposed = false;
  function connect(index) {
    if (disposed) return;
    if (index === urls.length) return onClose();
    try {
      socket = new WebSocket(urls[index]);
    } catch {
      return connect(index + 1);
    }
    let received = false;
    socket.onopen = () => { if (!disposed) onOpen(); };
    socket.onmessage = (event) => {
      if (disposed) return;
      received = true;
      onMessage(event);
    };
    socket.onclose = () => {
      if (disposed) return;
      if (received) onClose();
      else connect(index + 1);
    };
  }
  queueMicrotask(() => connect(0));
  return {
    get readyState() { return socket?.readyState; },
    close() {
      disposed = true;
      socket?.close();
    },
  };
}
