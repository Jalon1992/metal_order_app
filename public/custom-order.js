(function () {
  const D = JSON.parse(document.getElementById('data').textContent);
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Drawings on this order: { id (saved file id or null), design, png (data URL when new/changed), url (saved image), key }
  let drawings = (D.files || []).map((f, i) => ({ id: f.id, design: f.design, png: null, url: f.url, key: 'f' + f.id }));
  let seq = 0;

  function productOptions(selected) {
    const groups = [['Metal profiles', 'metal', D.catalog.profile], ['Trim pieces', 'trim', D.catalog.trim],
      ['Custom trims (drawn)', 'trim', drawings.map((d) => d.design && d.design.title).filter(Boolean)]];
    let found = false; let html = '<option value="">Choose product…</option>';
    groups.forEach(([label, kind, names]) => {
      if (!names.length) return;
      html += `<optgroup label="${esc(label)}">` + names.map((n) => {
        const v = kind + '|' + n; const sel = v === selected; if (sel) found = true;
        return `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(n)}</option>`;
      }).join('') + '</optgroup>';
    });
    if (selected && !found) { const [kind, ...rest] = selected.split('|'); html += `<option value="${esc(selected)}" selected>${esc(rest.join('|'))} (${kind})</option>`; }
    return html;
  }

  function addLine(it) {
    const tr = document.createElement('tr');
    const val = it ? `${it.kind}|${it.part}` : '';
    tr.innerHTML = `<td><select class="product" aria-label="Product">${productOptions(val)}</select></td>
      <td><input type="text" class="len" aria-label="Length"></td>
      <td><input type="number" class="qty" min="0" step="1" aria-label="Qty"></td>
      <td><input type="text" class="note" aria-label="Note"></td>
      <td class="num lf">—</td>
      <td><button type="button" class="linkbtn rm" aria-label="Remove line">✕</button></td>`;
    if (it) {
      tr.querySelector('.len').value = it.length_in ? Units.formatItemLength({ kind: it.kind, length_in: it.length_in }, D.metalFmt) : (it.length || '');
      tr.querySelector('.note').value = it.note || '';
    }
    tr.querySelector('.qty').value = it ? it.qty : 1;
    tr.querySelector('.rm').onclick = () => { tr.remove(); recalc(); };
    $('lines').appendChild(tr);
    recalc();
    return tr;
  }

  function refreshProductLists() {
    $('lines').querySelectorAll('select.product').forEach((s) => { const v = s.value; s.innerHTML = productOptions(v); });
  }

  function recalc() {
    let pcs = 0, lf = 0;
    $('lines').querySelectorAll('tr').forEach((tr) => {
      const raw = tr.querySelector('.len').value.trim();
      const len = raw ? Units.parseLength(raw, D.unit) : 0;
      const qty = parseInt(tr.querySelector('.qty').value, 10) || 0;
      tr.querySelector('.len').style.borderColor = raw && !isFinite(len) ? 'var(--bad)' : '';
      const l = isFinite(len) && len > 0 ? Units.linearFeet(len, qty) : 0;
      tr.querySelector('.lf').textContent = l ? Units.fmtNum(l) : '—';
      pcs += qty; lf += l;
    });
    $('pcs').textContent = pcs; $('lf').textContent = Units.fmtNum(lf);
  }
  $('lines').addEventListener('input', recalc);
  $('lines').addEventListener('change', recalc);
  $('addLine').onclick = () => addLine().querySelector('select').focus();

  function renderCards() {
    const box = $('drawingCards');
    box.innerHTML = drawings.length ? '' : '<p class="muted" style="margin:0">No custom trims yet. Click “Draw a custom trim” to design one.</p>';
    drawings.forEach((d) => {
      const card = document.createElement('div'); card.className = 'drawing-card';
      const so = d.design ? TrimDesigner.fmtIn(TrimDesigner.stretchOut(d.design)) : '';
      card.innerHTML = `<img alt="Custom trim drawing ${esc(d.design ? d.design.title : '')}" src="${esc(d.png || d.url)}">
        <div><strong>${esc(d.design ? d.design.title : 'Drawing')}</strong></div>
        <div class="muted">${so ? 'Stretch-out ' + esc(so) : ''}${d.design && d.design.notes ? ' · ' + esc(d.design.notes) : ''}</div>
        <div class="actions" style="margin-top:8px">${d.design ? '<button type="button" class="btn sm" data-edit>✎ Edit</button>' : ''}<button type="button" class="btn sm danger" data-del>Remove</button></div>`;
      const edit = card.querySelector('[data-edit]');
      if (edit) edit.onclick = () => openDesigner(d);
      card.querySelector('[data-del]').onclick = () => {
        if (!confirm('Remove this drawing from the order?')) return;
        drawings = drawings.filter((x) => x !== d); renderCards(); refreshProductLists();
      };
      box.appendChild(card);
    });
  }

  function openDesigner(existing) {
    const oldTitle = existing && existing.design ? existing.design.title : null;
    TrimDesigner.open({
      design: existing && existing.design,
      title: existing ? '' : `Custom trim ${String.fromCharCode(65 + drawings.length)}`,
      onSave: async ({ design, png, stretchOut }) => {
        if (drawings.some((x) => x !== existing && x.design && x.design.title.toLowerCase() === design.title.toLowerCase())) throw new Error('Another drawing on this order already has that name.');
        if (existing) { existing.design = design; existing.png = png; }
        else drawings.push({ id: null, design, png, key: 'n' + (++seq) });
        renderCards(); refreshProductLists();
        // Keep the order lines in step with the drawing
        const rows = [...$('lines').querySelectorAll('tr')];
        const note = `See drawing · stretch-out ${TrimDesigner.fmtIn(stretchOut)}`;
        const match = rows.find((tr) => tr.querySelector('select').value === 'trim|' + (oldTitle || design.title));
        if (match) {
          match.querySelector('select').innerHTML = productOptions('trim|' + design.title);
          const n = match.querySelector('.note'); if (!n.value || /^See drawing/.test(n.value)) n.value = note;
        } else {
          const tr = addLine({ kind: 'trim', part: design.title, qty: 1, note, length: '' });
          tr.querySelector('.len').focus();
        }
      },
    });
  }
  $('drawTrim').onclick = () => openDesigner(null);

  $('customForm').addEventListener('submit', (e) => {
    const items = []; let bad = false;
    $('lines').querySelectorAll('tr').forEach((tr) => {
      const v = tr.querySelector('select').value; if (!v) return;
      const [kind, ...rest] = v.split('|');
      const raw = tr.querySelector('.len').value.trim();
      if (raw && !isFinite(Units.parseLength(raw, D.unit))) bad = true;
      items.push({ kind, part: rest.join('|'), length: raw, qty: tr.querySelector('.qty').value, note: tr.querySelector('.note').value });
    });
    const err = (m) => { e.preventDefault(); $('formErr').innerHTML = `<div class="alert error">${esc(m)}</div>`; };
    if (bad) return err('One or more lengths could not be read (outlined in red).');
    if (!items.some((i) => parseInt(i.qty, 10) > 0)) return err('Add at least one product with a quantity.');
    $('items_json').value = JSON.stringify(items);
    $('drawings_json').value = JSON.stringify(drawings.map((d) => ({ id: d.id, design: d.design, png: d.png })));
  });

  // Restore draft / defaults
  const def = D.suppliers.find((s) => s.is_default);
  if (def) $('supplier_id').value = def.id;
  if (D.draft) {
    const d = D.draft;
    ['supplier_id', 'color', 'finish', 'job_name', 'ship_to', 'notes', 'needed_by'].forEach((k) => { if (d[k] != null) $(k).value = d[k]; });
    renderCards();
    (d.items || []).forEach((it) => addLine(it));
  } else {
    renderCards();
    addLine();
  }
})();
