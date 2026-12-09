'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const format = n => Number(n.toFixed(1)).toLocaleString('ko-KR');
  function updateCalculator() {
    const baseMinutes = Number($('training').value);
    const passMultiplier = $('pass').checked ? 2 : 1;
    const before = baseMinutes / passMultiplier;
    const used = Math.min(before / 2, 10);
    const after = used + Math.max(before - 20, 0);
    const saved = before - after;
    $('trainingValue').textContent = `${baseMinutes}분`;
    $('chartContext').textContent = passMultiplier === 2 ? '2배 패스 보유 · XP 총 4배' : '패스 미보유 · XP 총 2배';
    $('beforeTime').textContent = `${format(before)}분`;
    $('afterTime').textContent = `${format(after)}분`;
    $('afterBar').style.width = `${after / before * 100}%`;
    $('savedTime').replaceChildren(document.createTextNode(format(saved)), Object.assign(document.createElement('small'), { textContent: '분' }));
    $('savedPercent').textContent = `${format(saved / before * 100)}% 단축`;
    $('bottleUsage').textContent = `가속 시간 ${format(used)}분 사용 · 남은 시간 ${format(10 - used)}분`;
    const other = Number($('otherTime').value);
    $('otherValue').textContent = `${other}분`;
    $('journeyBefore').textContent = `${format(before + other)}분`;
    $('journeyAfter').textContent = `${format(after + other)}분`;
    $('journeyPercent').textContent = `${format(saved / (before + other) * 100)}% 단축`;
    $('journeyTrainBefore').style.width = `${before / (before + other) * 100}%`;
    $('journeyOtherBefore').style.width = `${other / (before + other) * 100}%`;
    $('journeyTrainAfter').style.width = `${after / (before + other) * 100}%`;
    $('journeyOtherAfter').style.width = `${other / (before + other) * 100}%`;
  }
  $('training').addEventListener('input', updateCalculator);
  $('pass').addEventListener('change', updateCalculator);
  $('otherTime').addEventListener('input', updateCalculator);
  updateCalculator();

  const objections = [...document.querySelectorAll('.objection')];
  function updateObjectionButton() {
    $('objectionToggle').textContent = objections.every(item => item.open) ? '모두 접기' : '모두 펼치기';
  }
  $('objectionToggle').addEventListener('click', () => {
    const open = !objections.every(item => item.open);
    objections.forEach(item => { item.open = open; });
    updateObjectionButton();
  });
  objections.forEach(item => item.addEventListener('toggle', updateObjectionButton));

  let remaining = 600;
  let earned = 0;
  let running = false;
  let interval = null;
  function renderDemo() {
    $('demoTime').textContent = `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
    $('demoStatus').textContent = remaining === 0 ? '소진 완료 · 기본 XP로 복귀' : running ? '훈련 중 · 획득 XP 2배' : '대기 · 훈련 시에만 차감';
    $('demoProgress').style.width = `${remaining / 600 * 100}%`;
    $('trainButton').disabled = running || remaining === 0;
    $('trainButton').setAttribute('aria-pressed', String(running));
    $('trainButton').textContent = remaining === 0 ? '사용 완료' : running ? '훈련 중' : remaining < 600 ? '훈련 재개' : '훈련 시작';
    $('moveButton').disabled = !running;
    $('demoEarned').textContent = `${format(earned / 60)}분 상당`;
  }
  function pause() {
    running = false;
    clearInterval(interval);
    interval = null;
    renderDemo();
  }
  $('trainButton').addEventListener('click', () => {
    if (running || remaining <= 0) return;
    running = true;
    renderDemo();
    interval = setInterval(() => {
      const delta = Math.min(30, remaining);
      remaining -= delta;
      earned += delta * 2;
      if (remaining <= 0) pause();
      else renderDemo();
    }, 1000);
  });
  $('moveButton').addEventListener('click', pause);
  $('resetButton').addEventListener('click', () => {
    pause();
    remaining = 600;
    earned = 0;
    renderDemo();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  renderDemo();
})();
