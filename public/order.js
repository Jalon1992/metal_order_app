(function () {
  const D = JSON.parse(document.getElementById('data').textContent);
  const $ = (id) => document.getElementById(id);
  const styleSel = $('style_id'), sizeSel = $('size_id'), supSel = $('supplier_id');
  const tpl = $('rowTpl');
  let dirty = false;

  function fillSizes(styleId, selected) {
    const list = D.sizes.filter((z) => String(z.style_id) === String(styleId));
    sizeSel.innerHTML = '';
    sizeSel.disabled = !styleId;
    const first = document.createElement('option');
    first.value = ''; first.textContent = styleId ? (list.length ? 'Select a size…' : 'No sizes for this style') : 'Select a style first';
    sizeSel.appendChild(first);
    list.forEach((z) => {
      const o = document.createElement('option');
      o.value = z.id; o.textContent = z.label + (z.n ? '' : ' (no items)');
      if (String(z.id) === String(selected)) o.selected = true;
      sizeSel.appendChild(o);
    });
  }

  function addRow(kind, it) {
    const tr = tpl.content.firstElementChild.cloneNode(true);
    tr.querySelector('.part').value = it ? it.part : '';
    tr.querySelector('.len').value = it && it.length_in ? Units.formatLength(it.length_in) : (it && it.length) || '';
    tr.querySelector('.qty').value = it ? it.qty : 1;
    tr.querySelector('.rm').onclick = () => { tr.remove(); dirty = true; recalc(); };
    tr.addEventListener('input', () => { dirty = true; recalc(); });
    $('tbody-' + kind).appendChild(tr);
    return tr;
  }

  function setItems(items) {
    $('tbody-metal').innerHTML = ''; $('tbody-trim').innerHTML = '';
    items.forEach((it) => addRow(it.kind === 'trim' ? 'trim' : 'metal', it));
    $('itemsWrap').hidden = false; $('itemsEmpty').hidden = true;
    dirty = false; recalc();
  }

  function recalc() {
    ['metal', 'trim'].forEach((k) => {
      let pcs = 0, lf = 0;
      $('tbody-' + k).querySelectorAll('tr').forEach((tr) => {
        const lenInput = tr.querySelector('.len');
        const raw = lenInput.value.trim();
        const len = raw ? Units.parseLength(raw, D.unit) : 0;
        const qty = parseInt(tr.querySelector('.qty').value, 10) || 0;
        lenInput.style.borderColor = raw && !isFinite(len) ? 'var(--bad)' : '';
        lenInput.title = raw && isFinite(len) ? Units.formatLength(len) : '';
        const l = isFinite(len) && len > 0 ? Units.linearFeet(len, qty) : 0;
        tr.querySelector('.lf').textContent = l ? Units.fmtNum(l) : '—';
        tr.style.opacity = qty ? 1 : 0.5;
        pcs += qty; lf += l;
      });
      $('pcs-' + k).textContent = pcs;
      $('lf-' + k).textContent = Units.fmtNum(lf);
    });
  }

  async function loadSize(sizeId) {
    if (!sizeId) return;
    if (dirty && !confirm('Replace the materials list with the list for this size? Your edits will be lost.')) return;
    const r = await fetch('/api/sizes/' + sizeId + '/items', { credentials: 'same-origin' });
    const { items } = await r.json();
    setItems(items);
    const z = D.sizes.find((s) => String(s.id) === String(sizeId));
    $('srcNote').textContent = items.length ? 'Loaded ' + items.length + ' lines from the ' + styleSel.selectedOptions[0].text + ' ' + z.label + ' list. You can adjust before previewing.' : 'This size has no items yet – add lines manually.';
  }

  styleSel.addEventListener('change', () => {
    fillSizes(styleSel.value);
    const st = D.styles.find((s) => String(s.id) === styleSel.value);
    if (st && st.supplier_id && D.suppliers.some((s) => s.id === st.supplier_id)) supSel.value = st.supplier_id;
  });
  sizeSel.addEventListener('change', () => loadSize(sizeSel.value));
  document.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => {
    addRow(b.dataset.add).querySelector('.part').focus(); dirty = true; recalc();
  }));

  $('orderForm').addEventListener('submit', (e) => {
    const items = [];
    let bad = false;
    ['metal', 'trim'].forEach((k) => $('tbody-' + k).querySelectorAll('tr').forEach((tr) => {
      const raw = tr.querySelector('.len').value.trim();
      if (raw && !isFinite(Units.parseLength(raw, D.unit))) bad = true;
      items.push({ kind: k, part: tr.querySelector('.part').value, length: raw, qty: tr.querySelector('.qty').value });
    }));
    if (bad) { e.preventDefault(); alert('One or more lengths could not be read (highlighted in red).'); return; }
    if (!items.some((i) => parseInt(i.qty, 10) > 0)) { e.preventDefault(); alert('Add at least one line with a quantity.'); return; }
    $('items_json').value = JSON.stringify(items);
  });

  // Defaults / restore draft
  const def = D.suppliers.find((s) => s.is_default);
  if (def) supSel.value = def.id;
  if (D.draft) {
    const d = D.draft;
    styleSel.value = d.style_id || '';
    fillSizes(d.style_id, d.size_id);
    if (d.supplier_id) supSel.value = d.supplier_id;
    ['color', 'trim_color', 'finish', 'job_name', 'ship_to', 'notes', 'needed_by'].forEach((k) => {
      const el = $(k); if (!el || d[k] == null) return;
      if (el.tagName === 'SELECT' && d[k] && ![...el.options].some((o) => o.value === d[k])) {
        const o = document.createElement('option'); o.textContent = d[k]; el.appendChild(o);
      }
      el.value = d[k];
    });
    setItems(d.items || []);
    $('srcNote').textContent = 'Editing saved draft.';
  } else if (D.styles.length === 1) {
    styleSel.value = D.styles[0].id; styleSel.dispatchEvent(new Event('change'));
  }
})();
