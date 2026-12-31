'use strict';

// What a chat runs beside its reply: one line on top of the message box while
// something runs, and behind it a list to follow, open or stop each job.
window.HuskChatJobs = (() => {
  const E = window.HuskChatEvents;
  const KIND_ICON = { agent: 'agent', command: 'terminal', workflow: 'workflow', monitor: 'eye' };
  const END_ICON = { done: 'check', error: 'cross', stopped: 'stop', ended: 'check' };
  const END_WORD = { done: 'Finished', error: 'Failed', stopped: 'Stopped', ended: 'Ended' };
  const SURE_MS = 3000;
  const ENDS_MS = 10000;

  // el, icon and fmtTokens are the thread's own helpers. openAgent(id) shows all an
  // agent did; leave() takes the keyboard back when the line goes.
  function create({ tabId, el, icon, fmtTokens, openAgent, leave }) {
    const api = window.husk.chat;
    const rows = new Map(); // job id -> its row
    let state = null;
    let open = false;
    let timer = null;

    const root = el('section', 'chat-jobs');
    root.setAttribute('aria-label', 'Running beside this chat');
    root.hidden = true;
    const head = el('button', 'chat-jobs-head');
    head.type = 'button';
    const beat = el('span', 'chat-jobs-beat');
    const words = el('span', 'chat-jobs-words');
    const time = el('span', 'chat-jobs-time');
    head.append(beat, words, time, icon('down', 'chat-jobs-chev'));
    const list = el('ul', 'chat-jobs-list');
    list.id = `chat-jobs-${String(tabId).replace(/[^\w-]/g, '')}`;
    head.setAttribute('aria-controls', list.id);
    // The same words for a screen reader, which hears nothing from inside a button.
    const told = el('span', 'chat-jobs-told');
    told.setAttribute('role', 'status');
    root.append(head, list, told);
    head.addEventListener('click', () => { open = !open; paint(); });
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !open) return;
      e.stopPropagation();
      open = false;
      head.focus();
      paint();
    });

    const running = (j) => j.status === 'running';
    const took = (j) => E.jobTime((running(j) ? Date.now() : j.endedAt) - j.startedAt);

    function paint() {
      const jobs = E.shownJobs(state);
      const live = jobs.filter(running);
      if (!live.length && (!open || !jobs.length)) open = false;
      if (!live.length && !open && root.contains(document.activeElement)) leave();
      root.hidden = !live.length && !open;
      root.classList.toggle('is-open', open);
      root.classList.toggle('is-still', !live.length);
      head.setAttribute('aria-expanded', String(open));
      head.title = open ? 'Hide the list' : 'See what is running';
      if (live.length) window.HuskMarks.put(beat, E.jobsMark(live));
      const label = live.length ? `${E.jobsLabel(live)} running` : 'Nothing running now';
      if (words.textContent !== label) words.textContent = told.textContent = label;
      list.hidden = !open;
      if (open) paintRows([...live, ...jobs.filter((j) => !running(j))]); else clear();
      tick();
      if (live.length && !timer) timer = setInterval(tick, 1000);
      else if (!live.length && timer) { clearInterval(timer); timer = null; }
    }

    function paintRows(jobs) {
      for (const [id, row] of rows) if (!jobs.some((j) => j.id === id)) { drop(row); rows.delete(id); }
      jobs.forEach((job, i) => {
        // One that runs again starts over.
        if (rows.has(job.id) && rows.get(job.id).job.startedAt !== job.startedAt) { drop(rows.get(job.id)); rows.delete(job.id); }
        if (!rows.has(job.id)) rows.set(job.id, build(job));
        const row = rows.get(job.id);
        fill(row, job);
        if (list.children[i] !== row.li) list.insertBefore(row.li, list.children[i] || null);
      });
    }

    function build(job) {
      const li = el('li', 'chat-job');
      const face = el('span', 'chat-job-face');
      const title = el('div', 'chat-job-title');
      const sub = el('div', 'chat-job-sub');
      const text = el('div', 'chat-job-words');
      text.append(title, sub);
      const clock = el('span', 'chat-job-time');
      const acts = el('div', 'chat-job-acts');
      li.append(face, text, clock, acts);
      const row = { id: job.id, job, li, face, title, sub, clock, look: '', trouble: '', out: null, see: null, stop: null, sure: null };
      const button = (cls, label, run) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', run); acts.append(b); return b; };
      if (job.kind === 'agent' || job.kind === 'workflow') row.see = button('chat-job-btn chat-job-see', 'Open', () => openAgent(job.id));
      if (job.kind === 'command') { row.see = button('chat-job-btn chat-job-see', 'Output', () => toggleOutput(row)); row.see.setAttribute('aria-expanded', 'false'); }
      row.stop = button('chat-job-btn chat-job-stop', '', () => stop(row));
      calm(row);
      return row;
    }

    function fill(row, job) {
      row.job = job;
      const look = [job.kind, job.status].join();
      if (row.look !== look) {
        row.look = look;
        row.li.dataset.state = job.status;
        row.face.replaceChildren(icon(running(job) ? KIND_ICON[job.kind] || 'other' : END_ICON[job.status]));
      }
      if (row.title.textContent !== job.title) { row.title.textContent = job.title; row.title.title = job.title; if (row.see) row.see.setAttribute('aria-label', `${row.see.textContent}: ${job.title}`); calm(row); }
      if (!running(job)) row.trouble = '';
      const facts = row.trouble || [
        running(job) ? doing(job) : END_WORD[job.status], job.status === 'error' ? E.jobFault(job.note) : '',
        job.steps ? `${job.steps} ${job.steps === 1 ? 'step' : 'steps'}` : '',
        job.tokens ? `${fmtTokens(job.tokens)} tokens` : '',
      ].filter(Boolean).join(' · ');
      if (row.sub.textContent !== facts) { row.sub.textContent = facts; row.sub.title = facts; }
      row.sub.classList.toggle('is-code', job.kind === 'command' && running(job) && !row.trouble);
      row.sub.classList.toggle('is-trouble', !!row.trouble);
      if (!running(job) && row.stop) {
        if (row.stop === document.activeElement) head.focus();
        clearTimeout(row.sure);
        row.stop.remove();
        row.stop = null;
        if (row.out) readOutput(row);
      }
    }

    // What it is doing this moment: for a command, the command itself.
    function doing(job) {
      const call = (state.items || []).find((it) => it.kind === 'tool' && it.id === job.toolId);
      if (job.kind === 'command') return (call && call.detail) || 'Running';
      if (job.doing && job.doing !== job.title) return job.doing;
      return job.tool ? `Using ${job.tool}` : { agent: 'Getting started', monitor: 'Watching' }[job.kind] || 'Running';
    }

    // Stopping cannot be undone, so the button asks once more in its own place.
    function calm(row) {
      clearTimeout(row.sure);
      row.sure = null;
      if (!row.stop) return;
      row.stop.disabled = false;
      row.stop.classList.remove('is-sure');
      row.stop.replaceChildren(icon('stop'));
      row.stop.title = 'Stop';
      row.stop.setAttribute('aria-label', `Stop: ${row.title.textContent}`);
    }
    async function stop(row) {
      if (!row.sure) {
        row.stop.classList.add('is-sure');
        row.stop.textContent = 'Stop it?';
        row.stop.title = 'Click again to stop it';
        row.stop.setAttribute('aria-label', `Click again to stop: ${row.title.textContent}`);
        row.sure = setTimeout(() => calm(row), SURE_MS);
        return;
      }
      clearTimeout(row.sure);
      row.trouble = '';
      row.stop.disabled = true;
      row.stop.textContent = 'Stopping';
      const res = await api.stopJob({ tabId, id: row.id }).catch(() => null);
      // One that does not end after all can be asked again.
      if (res && res.ok) row.sure = setTimeout(() => calm(row), ENDS_MS);
      if ((res && res.ok) || !row.stop) return;
      calm(row);
      row.trouble = `Could not stop it. ${(res && res.error) || 'The CLI did not answer.'}`;
      fill(row, row.job);
    }

    function toggleOutput(row) {
      if (row.out) { row.out.remove(); row.out = null; } else {
        row.out = el('pre', 'chat-job-out');
        row.out.tabIndex = 0;
        row.out.setAttribute('aria-label', `Output of ${row.title.textContent}`);
        row.li.append(row.out);
        readOutput(row).then(() => { if (row.out) row.li.scrollIntoView({ block: 'nearest' }); });
      }
      row.see.setAttribute('aria-expanded', String(!!row.out));
    }
    async function readOutput(row) {
      if (row.reading) return;
      row.reading = true;
      const res = await api.jobOutput({ tabId, id: row.id }).catch(() => null);
      row.reading = false;
      const { out } = row;
      if (!out) return;
      const text = res && res.ok ? res.text || 'Nothing printed yet.' : (res && res.error) || 'Its output cannot be shown here.';
      out.classList.toggle('is-note', !(res && res.ok && res.text));
      const picked = window.getSelection();
      if (out.textContent === text || (picked && !picked.isCollapsed && out.contains(picked.anchorNode))) return;
      const atEnd = out.scrollHeight - out.scrollTop - out.clientHeight < 12;
      out.textContent = text;
      if (atEnd) out.scrollTop = out.scrollHeight;
    }

    // The clocks, and the output of what is still printing.
    function tick() {
      if (root.offsetParent === null) return;
      const live = E.runningJobs(state);
      time.textContent = live.length ? E.jobTime(Date.now() - Math.min(...live.map((j) => j.startedAt))) : '';
      for (const row of rows.values()) {
        row.clock.textContent = took(row.job);
        if (row.out && running(row.job)) readOutput(row);
      }
    }

    function drop(row) { clearTimeout(row.sure); row.li.remove(); }
    function clear() { for (const row of rows.values()) drop(row); rows.clear(); }

    return {
      el: root,
      update(next) { if (state && next.jobs === state.jobs) { state = next; return; } state = next; paint(); },
      destroy() { clearInterval(timer); clear(); },
    };
  }

  return { create };
})();
