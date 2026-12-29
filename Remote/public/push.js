// Notifications work even when no thread page is open. Do not cache or intercept workspace requests.
const messages = {
  enabled: ["Test notification.", "確認通知です。"],
  done: ["Work finished.", "作業が完了しました。"],
  failed: ["Work stopped with an error.", "作業中にエラーが発生しました。"],
  approval: ["Approval needed.", "承認を待っています。"],
  question: ["The agent has a question. Reply on your Mac.", "エージェントから質問があります。Mac で回答してください。"],
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

self.addEventListener("push", event => {
  const { projectName, kind, threadID, device } = event.data.json();
  const japanese = self.navigator.language.startsWith("ja");
  const title = kind === "enabled" ? (japanese ? "通知設定" : "Notifications")
    : projectName || (japanese ? "プロジェクトなし" : "No project");
  const body = messages[kind][japanese ? 1 : 0];
  event.waitUntil(self.registration.showNotification(title, {
    body, icon: "/icon-180.png", tag: device && threadID ? device + ":" + threadID : threadID,
    renotify: Boolean(threadID), data: device ? { threadID, device } : { threadID },
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil(openThread(event.notification.data?.threadID, event.notification.data?.device));
});

async function openThread(id, device) {
  const path = uuid.test(id) ? "/t/" + id : "/";
  const target = new URL(path + (uuid.test(device) ? "#device=" + device : ""), self.location.origin).href;
  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const showing = pages.find(page => page.url === target);
  if (showing) return showing.focus();
  return self.clients.openWindow(target);
}
