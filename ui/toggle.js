'use strict';

const btn = document.getElementById('showBtn');
const msg = document.getElementById('msg');

async function invoke(action) {
  const bridge = window.tx5dr;
  if (!bridge || typeof bridge.invoke !== 'function') throw new Error('TX-5DR bridge 不可用');
  if (bridge.ready && typeof bridge.ready.then === 'function') await bridge.ready;
  return bridge.invoke(action, {});
}

btn.addEventListener('click', async () => {
  btn.disabled = true;
  try {
    await invoke('showPanel');
    msg.textContent = '已显示，关闭本弹窗即可';
  } catch (error) {
    msg.textContent = `显示失败：${error && error.message ? error.message : error}`;
  } finally {
    btn.disabled = false;
  }
});
