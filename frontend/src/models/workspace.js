export async function api(path, data, method = data ? "POST" : "GET", onText) {
  const upload = data instanceof File;
  const res = await fetch("/api/" + path, {
    method,
    headers: {
      "X-Workspace": "1",
      "Content-Type": upload ? "application/octet-stream" : "application/json",
    },
    body: upload ? data : JSON.stringify(data),
  });
  if (!res.ok) {
    if (res.status === 401 && path !== "login") location.reload();
    throw Error((await res.json()).error);
  }
  if (!onText) return res.json();
  let buf = "";
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw Error("Connection interrupted.");
    const lines = (buf + value).split("\n");
    buf = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.error) throw Error(item.error);
      if (item.done) return item.sources;
      onText(item.text);
    }
  }
}
