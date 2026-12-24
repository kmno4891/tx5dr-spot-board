'use strict';

const btn = document.getElementById('toggleBtn');
const msg = document.getElementById('msg');
let visible = true;
let ready = false;

async function invoke(action, data = {}) {
  const bridge = window.tx5dr;
  if (!bridge || typeof bridge.invoke !== 'function') throw new Error('TX-5DR bridge 不可用');
  if (bridge.ready && typeof bridge.ready.then === 'function') await bridge.ready;
  return bridge.invoke(action, data);
}

function paint() {
  btn.disabled = !ready;
  btn.textContent = !ready ? '读取状态…' : (visible ? '关闭 DX 报点面板' : '开启 DX 报点面板');
  btn.className = visible ? '' : 'off';
}

async function refreshState() {
  try {
    const res = await invoke('panelState');
    visible = !!res?.visible;
  } catch (error) {
    msg.textContent = `读取状态失败：${error && error.message ? error.message : error}`;
  } finally {
    ready = true;
    paint();
  }
}

btn.addEventListener('click', async () => {
  if (!ready) return;
  btn.disabled = true;
  try {
    const res = await invoke(visible ? 'hidePanel' : 'showPanel');
    visible = !!res?.visible;
    paint();
    msg.textContent = visible ? '已开启，关闭本弹窗即可' : '已关闭，可重新点此按钮开启';
  } catch (error) {
    msg.textContent = `操作失败：${error && error.message ? error.message : error}`;
    paint();
  }
});

void refreshState();
