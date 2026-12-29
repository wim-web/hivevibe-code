import { ipcRenderer } from "electron";
import { description, maxFrame, sendFrame, type FromPeer, type ToPeer } from "../../../Remote/src/shared/rtc";

// Sandboxed, isolated from the desktop bridge and from remote JavaScript.
const peers = new Map<string, { pc: RTCPeerConnection; channel: RTCDataChannel }>();
function reply(id: string, packet: FromPeer) {
  ipcRenderer.send("rtc", id, packet);
}

function close(id: string) {
  const peer = peers.get(id);
  if (!peer) return;
  peers.delete(id);
  peer.pc.close();
  reply(id, { op: "close" });
}

async function run(id: string, packet: ToPeer) {
  if (packet.op === "offer") {
    const pc = new RTCPeerConnection({ iceServers: packet.ice });
    const channel = pc.createDataChannel("hvc-v1");
    peers.set(id, { pc, channel });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") close(id);
    };
    channel.onopen = () => reply(id, { op: "open" });
    channel.onmessage = ({ data }) => {
      if (typeof data !== "string" || data.length > maxFrame) return close(id);
      reply(id, { op: "data", text: data });
    };
    channel.onerror = channel.onclose = () => close(id);
    const sdp = await description(pc, true);
    if (peers.has(id)) reply(id, { op: "offer", sdp });
    return;
  }
  const peer = peers.get(id);
  if (!peer) return;
  if (packet.op === "close") close(id);
  if (packet.op === "answer") await peer.pc.setRemoteDescription({ type: "answer", sdp: packet.sdp });
  if (packet.op === "send") {
    await sendFrame(peer.channel, packet.text);
    reply(id, { op: "drain" });
  }
}

ipcRenderer.on("rtc", (_, id: string, packet: ToPeer) => {
  void run(id, packet).catch(() => close(id));
});
ipcRenderer.send("rtc-ready");
