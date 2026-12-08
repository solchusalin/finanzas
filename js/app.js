import {
  loadLocal, loadState, save, uid, parseBackup,
  CLOUD, TEST_MODE, getUser, signIn, signOut, onSyncStatus, onRemoteConflict, retryPending, hasPending,
} from './store.js';

// Arranca con la copia local para mostrar algo al instante; boot() la
// reemplaza por la de la nube si hay sesión.
let state = loadLocal();
let user = null;
const ui = {
  tab: readPref('tab') || 'pareja',
  month: toISODate(new Date()).slice(0, 7), // 'YYYY-MM'
};

// ---------- Utilidades ----------
const $ = (sel, root = document) => root.querySelector(sel);
const fmtARS = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 });
const fmtUSD = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toISODate(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}
function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  return toISODate(new Date(y, m - 1 + delta, 1)).slice(0, 7);
}
function monthName(ym) {
  const [y, m] = ym.split('-').map(Number);
  const s = new Date(y, m - 1, 1).toLocaleDateString('es-AR', { month: 'long', year: 'numeric' });
  return s[0].toUpperCase() + s.slice(1);
}
function shortDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
}
function readPref(k) { try { return localStorage.getItem('pref-' + k); } catch { return null; } }
function writePref(k, v) { try { localStorage.setItem('pref-' + k, v); } catch { /* sin storage */ } }

// Todo se suma en pesos: si el gasto fue en dólares, se usa SU cotización.
const toARS = (e) => (e.currency === 'USD' ? e.amount * e.rate : e.amount);
const sum = (list, fn) => list.reduce((acc, x) => acc + fn(x), 0);
const inMonth = (item) => item.date.slice(0, 7) === ui.month;
const byDateDesc = (a, b) => b.date.localeCompare(a.date);

function monthsBetween(fromYM, toYM) {
  const [y1, m1] = fromYM.split('-').map(Number);
  const [y2, m2] = toYM.split('-').map(Number);
  return (y2 - y1) * 12 + (m2 - m1);
}

const installmentsOf = (e) => (e.payment === 'credito' ? e.installments || 1 : 1);
const cardOf = (e) => state.settings.cards.find((c) => c.id === e.cardId);

// Mes en que vence la primera cuota. Si la compra es hasta el día de cierre
// entra en el resumen de ese mes; si es después, en el siguiente. El resumen
// vence el mismo mes del cierre o el siguiente, según los días de la tarjeta.
function firstDueMonth(e) {
  const ym = e.date.slice(0, 7);
  const card = e.payment === 'credito' ? cardOf(e) : null;
  if (!card) return ym; // débito, o crédito sin tarjeta cargada
  const day = Number(e.date.slice(8, 10));
  const closeYM = day <= card.closingDay ? ym : shiftMonth(ym, 1);
  return card.dueDay > card.closingDay ? closeYM : shiftMonth(closeYM, 1);
}

// "Lo que gastaste": compras hechas en el mes, por el monto total.
function purchases(scope) {
  return state.expenses
    .filter((e) => e.scope === scope && inMonth(e))
    .map((e) => ({ ...e, value: toARS(e) }));
}

// "Lo que te sale": débitos del mes + cuotas de tarjeta que vencen en el mes.
function cashOut(scope) {
  const out = [];
  for (const e of state.expenses) {
    if (e.scope !== scope) continue;
    const n = installmentsOf(e);
    const k = monthsBetween(firstDueMonth(e), ui.month);
    if (k < 0 || k >= n) continue;
    out.push({ ...e, value: toARS(e) / n, cuota: k + 1, n });
  }
  return out;
}

// Saldo acumulado entre la pareja. Positivo = la pareja me debe a mí.
function coupleBalance() {
  let b = 0;
  for (const e of state.expenses) {
    if (e.scope !== 'shared') continue;
    const v = toARS(e);
    if (e.paidBy === 'me') b += v * (100 - e.splitMe) / 100; // la parte del otro la puse yo
    else b -= v * e.splitMe / 100;                           // mi parte la puso el otro
  }
  for (const s of state.settlements) b += s.from === 'me' ? s.amount : -s.amount;
  return b;
}

function persist() {
  save(state);
  render();
}

// ---------- Render ----------
function render() {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === ui.tab));
  $('#monthLabel').textContent = monthName(ui.month);
  $('#monthNav').hidden = ui.tab === 'ajustes';
  $('#addBtn').hidden = ui.tab === 'ajustes';
  const view = $('#view');
  if (ui.tab === 'pareja') view.innerHTML = renderPareja();
  else if (ui.tab === 'personal') view.innerHTML = renderPersonal();
  else view.innerHTML = renderAjustes();
}

function renderPareja() {
  const { me, partner } = state.settings;
  const list = purchases('shared');
  const total = sum(list, (x) => x.value);
  const paidMe = sum(list.filter((x) => x.paidBy === 'me'), (x) => x.value);
  const myShare = sum(list, (x) => x.value * x.splitMe / 100);

  const bal = coupleBalance();
  let balText = 'Están a mano';
  if (bal >= 1) balText = `${esc(partner)} te debe <strong>${fmtARS.format(bal)}</strong>`;
  else if (bal <= -1) balText = `Le debés a ${esc(partner)} <strong>${fmtARS.format(-bal)}</strong>`;

  const settlements = state.settlements.filter(inMonth);
  const rows = [
    ...list.map((e) => ({ kind: 'expense', item: e })),
    ...settlements.map((s) => ({ kind: 'settle', item: s })),
  ].sort((a, b) => byDateDesc(a.item, b.item));

  return `
    <section class="card balance ${bal >= 1 ? 'pos' : bal <= -1 ? 'neg' : ''}">
      <p class="balance-text">${balText}</p>
      <p class="hint">Saldo acumulado de todos los meses</p>
      <button class="secondary" data-action="settle">Registrar pago</button>
    </section>

    <section class="card">
      <div class="stat-main"><span>Gastos compartidos del mes</span><strong>${fmtARS.format(total)}</strong></div>
      <div class="stat-grid">
        <div><span>Puso ${esc(me)}</span><strong>${fmtARS.format(paidMe)}</strong></div>
        <div><span>Puso ${esc(partner)}</span><strong>${fmtARS.format(total - paidMe)}</strong></div>
        <div><span>Le toca a ${esc(me)}</span><strong>${fmtARS.format(myShare)}</strong></div>
        <div><span>Le toca a ${esc(partner)}</span><strong>${fmtARS.format(total - myShare)}</strong></div>
      </div>
    </section>

    ${renderCategories(list)}
    ${renderList(rows, 'Todavía no hay gastos compartidos este mes.')}
  `;
}

function renderPersonal() {
  const bought = purchases('personal');
  const incomes = state.incomes.filter(inMonth);
  const income = sum(incomes, toARS);

  // Lo que sale de tu bolsillo este mes.
  const out = cashOut('personal');
  const debit = sum(out.filter((x) => x.payment !== 'credito'), (x) => x.value);
  const credit = sum(out.filter((x) => x.payment === 'credito'), (x) => x.value);
  // Tu parte de los gastos de pareja también sale de tu ingreso,
  // en el mes en que se paga (si fue con tarjeta, cuando vence la cuota).
  const sharedShare = sum(cashOut('shared'), (x) => x.value * x.splitMe / 100);
  const left = income - debit - credit - sharedShare;

  const rows = [
    ...incomes.map((i) => ({ kind: 'income', item: i })),
    ...bought.map((e) => ({ kind: 'expense', item: e })),
  ].sort((a, b) => byDateDesc(a.item, b.item));

  return `
    <section class="card">
      <div class="stat-main"><span>Ingresos del mes</span><strong class="income">${fmtARS.format(income)}</strong></div>
      <div class="breakdown">
        <div><span>Gastos con débito</span><span>− ${fmtARS.format(debit)}</span></div>
        <div><span>Cuotas de tarjeta que vencen</span><span>− ${fmtARS.format(credit)}</span></div>
        <div><span>Tu parte de gastos de pareja</span><span>− ${fmtARS.format(sharedShare)}</span></div>
        <div class="total ${left < 0 ? 'neg' : ''}"><span>Te queda</span><strong>${fmtARS.format(left)}</strong></div>
      </div>
      <button class="secondary" data-action="income">+ Agregar ingreso</button>
    </section>

    <section class="card">
      <div class="stat-main"><span>Gastaste este mes</span><strong>${fmtARS.format(sum(bought, (x) => x.value))}</strong></div>
      <p class="hint">Compras personales hechas este mes, por el total aunque sean en cuotas.</p>
    </section>

    ${renderDueCards()}
    ${renderCategories(bought)}
    ${renderList(rows, 'Todavía no hay movimientos personales este mes.')}
  `;
}

// Resumen esperado de cada tarjeta tuya: para compararlo con el del banco.
function renderDueCards() {
  const cards = state.settings.cards.filter((c) => c.owner === 'me');
  if (!cards.length) return '';
  const due = [...cashOut('personal'), ...cashOut('shared')].filter((x) => x.payment === 'credito');
  const blocks = cards.map((c) => {
    const items = due.filter((x) => x.cardId === c.id).sort(byDateDesc);
    if (!items.length) return '';
    return `
      <details>
        <summary><span>${esc(c.name)} <span class="item-meta" style="display:inline">· vence el ${c.dueDay}</span></span>
          <strong>${fmtARS.format(sum(items, (x) => x.value))}</strong></summary>
        <ul>
          ${items.map((x) => `
            <li><span>${esc(x.description || x.category)}${x.n > 1 ? ` (${x.cuota}/${x.n})` : ''}${x.scope === 'shared' ? ' · pareja' : ''}</span>
              <span>${fmtARS.format(x.value)}</span></li>`).join('')}
        </ul>
      </details>`;
  }).join('');
  if (!blocks.trim()) return '';
  return `
    <section class="card">
      <h3>Resúmenes de tarjeta que vencen este mes</h3>
      <div class="due-cards">${blocks}</div>
      <p class="hint">Compará con el resumen del banco: si no coincide, falta cargar algo o hay un cargo raro.</p>
    </section>`;
}

function renderCategories(list) {
  if (!list.length) return '';
  const totals = new Map();
  for (const x of list) totals.set(x.category, (totals.get(x.category) || 0) + x.value);
  const sorted = [...totals].sort((a, b) => b[1] - a[1]);
  const max = sorted[0][1] || 1;
  return `
    <section class="card">
      <h3>Por categoría</h3>
      <ul class="cats">
        ${sorted.map(([cat, v]) => `
          <li>
            <div class="cat-head"><span>${esc(cat)}</span><span>${fmtARS.format(v)}</span></div>
            <div class="bar"><div style="width:${Math.max(2, (v / max) * 100)}%"></div></div>
          </li>`).join('')}
      </ul>
    </section>`;
}

function renderList(rows, emptyText) {
  if (!rows.length) return `<p class="empty">${emptyText}<br>Tocá <strong>+</strong> para cargar uno.</p>`;
  const { me, partner } = state.settings;
  return `
    <section class="card">
      <h3>Movimientos</h3>
      <ul class="items">
        ${rows.map(({ kind, item }) => {
          if (kind === 'income') {
            const amount = item.currency === 'USD'
              ? `+ ${fmtUSD.format(item.amount)}<small>${fmtARS.format(toARS(item))}</small>`
              : `+ ${fmtARS.format(item.amount)}`;
            return `
              <li class="item income" data-income="${item.id}">
                <div class="item-main"><span class="item-title">${esc(item.description || 'Ingreso')}</span>
                  <span class="item-meta">Ingreso · ${shortDate(item.date)}</span></div>
                <div class="item-amount">${amount}</div>
              </li>`;
          }
          if (kind === 'settle') {
            const who = item.from === 'me' ? `${me} le pagó a ${partner}` : `${partner} le pagó a ${me}`;
            return `
              <li class="item settle" data-settle="${item.id}">
                <div class="item-main"><span class="item-title">${esc(who)}</span>
                  <span class="item-meta">Pago · ${shortDate(item.date)}</span></div>
                <div class="item-amount">${fmtARS.format(item.amount)}</div>
              </li>`;
          }
          const meta = [esc(item.category), shortDate(item.date)];
          if (item.scope === 'shared') {
            meta.push(`pagó ${esc(item.paidBy === 'me' ? me : partner)}`);
            meta.push(`${item.splitMe}/${100 - item.splitMe}`);
          }
          if (item.payment === 'credito') meta.push(esc(cardOf(item)?.name ?? 'crédito'));
          const n = installmentsOf(item);
          let amount;
          if (n > 1) amount = `${fmtARS.format(toARS(item))}<small>${n} cuotas de ${fmtARS.format(toARS(item) / n)}</small>`;
          else if (item.currency === 'USD') amount = `${fmtUSD.format(item.amount)}<small>${fmtARS.format(toARS(item))}</small>`;
          else amount = fmtARS.format(item.amount);
          return `
            <li class="item" data-expense="${item.id}">
              <div class="item-main"><span class="item-title">${esc(item.description || item.category)}</span>
                <span class="item-meta">${meta.join(' · ')}</span></div>
              <div class="item-amount">${amount}</div>
            </li>`;
        }).join('')}
      </ul>
    </section>`;
}

function renderAjustes() {
  const s = state.settings;
  return `
    <section class="card">
      <h3>Nombres</h3>
      <div class="row">
        <label class="grow">Vos<input id="setMe" type="text" value="${esc(s.me)}"></label>
        <label class="grow">Tu pareja<input id="setPartner" type="text" value="${esc(s.partner)}"></label>
      </div>
    </section>

    <section class="card">
      <h3>División por defecto</h3>
      <p class="hint">Se usa al cargar un gasto compartido nuevo. Después la podés cambiar en cada gasto.</p>
      <input id="setSplit" type="range" min="0" max="100" step="1" value="${s.defaultSplitMe}">
      <p class="split-label" id="setSplitLabel">${splitText(s.defaultSplitMe)}</p>
    </section>

    <section class="card">
      <h3>Categorías</h3>
      <ul class="chips editable">
        ${s.categories.map((c, i) => `<li>${esc(c)} <button data-remove-cat="${i}" aria-label="Quitar ${esc(c)}">×</button></li>`).join('')}
      </ul>
      <form id="addCatForm" class="row">
        <input class="grow" name="cat" type="text" placeholder="Nueva categoría" autocomplete="off">
        <button type="submit" class="secondary">Agregar</button>
      </form>
    </section>

    <section class="card">
      <h3>Tarjetas de crédito</h3>
      <p class="hint">Con el día de cierre y de vencimiento calculo en qué mes te sale cada cuota.</p>
      ${s.cards.length ? `
        <ul class="cards-list">
          ${s.cards.map((c) => `
            <li>
              <div><strong>${esc(c.name)}</strong>
                <span class="item-meta">${esc(c.owner === 'me' ? s.me : s.partner)} · cierra el ${c.closingDay} · vence el ${c.dueDay}</span></div>
              <button data-remove-card="${c.id}" aria-label="Quitar ${esc(c.name)}">×</button>
            </li>`).join('')}
        </ul>` : ''}
      <form id="addCardForm" class="card-form">
        <label class="grow">Nombre<input name="name" type="text" placeholder="Ej: Visa Galicia" autocomplete="off"></label>
        <label>De<select name="owner"><option value="me">${esc(s.me)}</option><option value="partner">${esc(s.partner)}</option></select></label>
        <label>Cierre (día)<input name="closingDay" type="number" inputmode="numeric" min="1" max="31" placeholder="25"></label>
        <label>Vence (día)<input name="dueDay" type="number" inputmode="numeric" min="1" max="31" placeholder="5"></label>
        <button type="submit" class="secondary">Agregar tarjeta</button>
      </form>
    </section>

    <section class="card">
      <h3>Backup</h3>
      <p class="hint">${CLOUD
        ? 'Tus datos se guardan en la nube. Igual conviene descargar un backup cada tanto.'
        : 'Los datos se guardan solo en este navegador. Descargá un backup cada tanto.'}</p>
      <div class="row">
        <button class="secondary" data-action="export">Descargar backup</button>
        <label class="secondary button-like">Restaurar backup<input id="importFile" type="file" accept="application/json" hidden></label>
      </div>
    </section>
    ${CLOUD && user ? `
    <section class="card">
      <h3>Cuenta</h3>
      <p class="hint">Entraste como ${esc(user.email)}</p>
      <div class="row"><button class="danger" data-action="logout">Cerrar sesión</button></div>
    </section>` : ''}
    ${TEST_MODE ? '<p class="empty">Modo prueba: estos datos están separados de los reales.</p>' : ''}`;
}

const splitText = (pctMe) => `${state.settings.me} ${pctMe}% · ${state.settings.partner} ${100 - pctMe}%`;

// ---------- Formulario de gasto ----------
const dlg = $('#expenseDialog');
const form = $('#expenseForm');
let editingId = null;

function openExpense(expense) {
  const s = state.settings;
  editingId = expense?.id ?? null;
  $('#formTitle').textContent = expense ? 'Editar gasto' : 'Nuevo gasto';
  $('#deleteBtn').hidden = !expense;
  $('#formError').textContent = '';
  $('#paidMeLabel').textContent = s.me;
  $('#paidPartnerLabel').textContent = s.partner;
  $('#defaultSplitBtn').textContent = `Por defecto (${s.defaultSplitMe}/${100 - s.defaultSplitMe})`;

  const cats = [...s.categories];
  if (expense && !cats.includes(expense.category)) cats.push(expense.category); // categoría borrada
  form.category.innerHTML = cats.map((c) => `<option>${esc(c)}</option>`).join('');

  const e = expense ?? {
    scope: ui.tab === 'personal' ? 'personal' : 'shared',
    amount: '', currency: 'ARS', rate: s.lastRate ?? '', description: '',
    category: cats[0], date: defaultDate(), paidBy: 'me', splitMe: s.defaultSplitMe,
    payment: 'debito', installments: 1,
  };
  form.payment.value = e.payment;
  form.installments.value = e.installments;
  pendingCardId = e.cardId ?? null;
  form.scope.value = e.scope;
  form.amount.value = e.amount;
  form.currency.value = e.currency;
  form.rate.value = e.rate ?? s.lastRate ?? '';
  form.description.value = e.description;
  form.category.value = e.category;
  form.date.value = e.date;
  form.paidBy.value = e.paidBy;
  form.splitMe.value = e.scope === 'shared' ? e.splitMe : s.defaultSplitMe;
  syncForm();
  dlg.showModal();
  if (!expense) form.amount.focus();
}

// Si estás mirando otro mes, el gasto nuevo se fecha en ese mes.
function defaultDate() {
  const today = toISODate(new Date());
  return today.slice(0, 7) === ui.month ? today : `${ui.month}-01`;
}

function syncForm() {
  const usd = form.currency.value === 'USD';
  $('#rateField').hidden = !usd;
  const amount = parseFloat(form.amount.value);
  const rate = parseFloat(form.rate.value);
  $('#arsPreview').textContent = usd && amount > 0 && rate > 0 ? `= ${fmtARS.format(amount * rate)}` : '';
  const credit = form.payment.value === 'credito';
  $('#creditFields').hidden = !credit;
  $('#paymentHint').hidden = credit;
  syncCardOptions(credit);
  const n = parseInt(form.installments.value, 10);
  const totalARS = usd ? amount * rate : amount;
  $('#installmentPreview').textContent = credit && n > 1 && totalARS > 0
    ? `${n} cuotas de ${fmtARS.format(totalARS / n)}` : '';
  $('#sharedFields').hidden = form.scope.value !== 'shared';
  $('#splitLabel').textContent = splitText(Number(form.splitMe.value));
}

// Las tarjetas que se ofrecen dependen de quién pagó (las mías o las de mi pareja).
let pendingCardId = null;
function syncCardOptions(credit) {
  const s = state.settings;
  const owner = form.scope.value === 'shared' ? form.paidBy.value : 'me';
  const ownerName = owner === 'me' ? s.me : s.partner;
  const cards = s.cards.filter((c) => c.owner === owner);
  const wanted = pendingCardId ?? form.cardId.value;
  const key = owner + '|' + cards.map((c) => c.id).join(',');
  if (form.cardId.dataset.key !== key) {
    form.cardId.innerHTML = cards.length
      ? cards.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')
      : '<option value="">Sin tarjeta cargada</option>';
    form.cardId.dataset.key = key;
  }
  if (cards.some((c) => c.id === wanted)) form.cardId.value = wanted;
  pendingCardId = null;
  $('#cardHint').textContent = credit && !cards.length
    ? `${ownerName} no tiene tarjetas cargadas en Ajustes: las cuotas se cuentan desde el mes de compra.`
    : '';
}

form.addEventListener('input', syncForm);
form.addEventListener('change', syncForm);
form.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-split]');
  if (!b) return;
  form.splitMe.value = b.dataset.split === 'default' ? state.settings.defaultSplitMe : b.dataset.split;
  syncForm();
});

form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const amount = parseFloat(form.amount.value);
  const currency = form.currency.value;
  const rate = parseFloat(form.rate.value);
  const err = (msg) => { $('#formError').textContent = msg; };
  if (!(amount > 0)) return err('Poné un monto mayor a cero.');
  if (currency === 'USD' && !(rate > 0)) return err('Para dólares necesito la cotización.');
  if (!form.date.value) return err('Falta la fecha.');
  const payment = form.payment.value;
  const installments = payment === 'credito' ? parseInt(form.installments.value || '1', 10) : 1;
  if (!(installments >= 1 && installments <= 60)) return err('Las cuotas tienen que ser entre 1 y 60.');

  const scope = form.scope.value;
  const expense = {
    id: editingId ?? uid(),
    date: form.date.value,
    description: form.description.value.trim(),
    amount,
    currency,
    rate: currency === 'USD' ? rate : null,
    category: form.category.value,
    scope,
    paidBy: scope === 'shared' ? form.paidBy.value : 'me',
    splitMe: scope === 'shared' ? Number(form.splitMe.value) : 100,
    payment,
    installments,
    cardId: payment === 'credito' ? (form.cardId.value || null) : null,
  };
  if (currency === 'USD') state.settings.lastRate = rate;

  const i = state.expenses.findIndex((x) => x.id === expense.id);
  if (i >= 0) state.expenses[i] = expense; else state.expenses.push(expense);
  dlg.close();
  persist();
});

$('#deleteBtn').addEventListener('click', () => {
  if (!confirm('¿Borrar este gasto?')) return;
  state.expenses = state.expenses.filter((x) => x.id !== editingId);
  dlg.close();
  persist();
});

// ---------- Ingresos ----------
const incomeDlg = $('#incomeDialog');
const incomeForm = $('#incomeForm');
let editingIncomeId = null;

function openIncome(income) {
  const s = state.settings;
  editingIncomeId = income?.id ?? null;
  $('#incomeTitle').textContent = income ? 'Editar ingreso' : 'Nuevo ingreso';
  $('#deleteIncomeBtn').hidden = !income;
  $('#incomeError').textContent = '';
  const i = income ?? { amount: '', currency: 'ARS', rate: null, description: '', date: defaultDate() };
  incomeForm.amount.value = i.amount;
  incomeForm.currency.value = i.currency;
  incomeForm.rate.value = i.rate ?? s.lastRate ?? '';
  incomeForm.description.value = i.description;
  incomeForm.date.value = i.date;
  syncIncomeForm();
  incomeDlg.showModal();
  if (!income) incomeForm.amount.focus();
}

function syncIncomeForm() {
  const usd = incomeForm.currency.value === 'USD';
  $('#incomeRateField').hidden = !usd;
  const amount = parseFloat(incomeForm.amount.value);
  const rate = parseFloat(incomeForm.rate.value);
  $('#incomeArsPreview').textContent = usd && amount > 0 && rate > 0 ? `= ${fmtARS.format(amount * rate)}` : '';
}
incomeForm.addEventListener('input', syncIncomeForm);
incomeForm.addEventListener('change', syncIncomeForm);

incomeForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const amount = parseFloat(incomeForm.amount.value);
  const currency = incomeForm.currency.value;
  const rate = parseFloat(incomeForm.rate.value);
  const err = (msg) => { $('#incomeError').textContent = msg; };
  if (!(amount > 0)) return err('Poné un monto mayor a cero.');
  if (currency === 'USD' && !(rate > 0)) return err('Para dólares necesito la cotización.');
  if (!incomeForm.date.value) return err('Falta la fecha.');
  const income = {
    id: editingIncomeId ?? uid(),
    date: incomeForm.date.value,
    description: incomeForm.description.value.trim(),
    amount,
    currency,
    rate: currency === 'USD' ? rate : null,
  };
  if (currency === 'USD') state.settings.lastRate = rate;
  const i = state.incomes.findIndex((x) => x.id === income.id);
  if (i >= 0) state.incomes[i] = income; else state.incomes.push(income);
  incomeDlg.close();
  persist();
});

$('#deleteIncomeBtn').addEventListener('click', () => {
  if (!confirm('¿Borrar este ingreso?')) return;
  state.incomes = state.incomes.filter((x) => x.id !== editingIncomeId);
  incomeDlg.close();
  persist();
});

// ---------- Registrar pago ----------
const settleDlg = $('#settleDialog');
const settleForm = $('#settleForm');

function openSettle() {
  const { me, partner } = state.settings;
  const bal = coupleBalance();
  $('#fromPartnerLabel').textContent = `${partner} → ${me}`;
  $('#fromMeLabel').textContent = `${me} → ${partner}`;
  $('#settleError').textContent = '';
  settleForm.from.value = bal < 0 ? 'me' : 'partner';
  settleForm.amount.value = Math.abs(bal) >= 1 ? Math.round(Math.abs(bal)) : '';
  settleForm.date.value = toISODate(new Date());
  settleDlg.showModal();
}

settleForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const amount = parseFloat(settleForm.amount.value);
  if (!(amount > 0)) { $('#settleError').textContent = 'Poné un monto mayor a cero.'; return; }
  state.settlements.push({ id: uid(), date: settleForm.date.value || toISODate(new Date()), amount, from: settleForm.from.value });
  settleDlg.close();
  persist();
});

document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

// ---------- Eventos generales ----------
document.querySelector('.tabs').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-tab]');
  if (!b) return;
  ui.tab = b.dataset.tab;
  writePref('tab', ui.tab);
  render();
});
$('#prevMonth').addEventListener('click', () => { ui.month = shiftMonth(ui.month, -1); render(); });
$('#nextMonth').addEventListener('click', () => { ui.month = shiftMonth(ui.month, 1); render(); });
$('#addBtn').addEventListener('click', () => openExpense(null));

$('#view').addEventListener('click', (ev) => {
  const exp = ev.target.closest('[data-expense]');
  if (exp) return openExpense(state.expenses.find((x) => x.id === exp.dataset.expense));

  const inc = ev.target.closest('[data-income]');
  if (inc) return openIncome(state.incomes.find((x) => x.id === inc.dataset.income));

  const st = ev.target.closest('[data-settle]');
  if (st) {
    if (confirm('¿Borrar este pago?')) {
      state.settlements = state.settlements.filter((x) => x.id !== st.dataset.settle);
      persist();
    }
    return;
  }

  const action = ev.target.closest('[data-action]')?.dataset.action;
  if (action === 'settle') openSettle();
  if (action === 'income') openIncome(null);
  if (action === 'export') exportBackup();
  if (action === 'logout' && confirm('¿Cerrar sesión? Los datos quedan en la nube.')) {
    signOut().then(() => location.reload());
  }

  const rmCard = ev.target.closest('[data-remove-card]');
  if (rmCard) {
    const id = rmCard.dataset.removeCard;
    const used = state.expenses.filter((e) => e.cardId === id).length;
    const msg = used
      ? `Hay ${used} gasto(s) con esta tarjeta. Si la quitás, sus cuotas se van a contar desde el mes de compra. ¿Quitarla?`
      : '¿Quitar esta tarjeta?';
    if (confirm(msg)) {
      state.settings.cards = state.settings.cards.filter((c) => c.id !== id);
      persist();
    }
    return;
  }

  const rm = ev.target.closest('[data-remove-cat]');
  if (rm) {
    const cats = state.settings.categories;
    if (cats.length <= 1) return alert('Tiene que quedar al menos una categoría.');
    cats.splice(Number(rm.dataset.removeCat), 1); // los gastos viejos conservan su categoría
    persist();
  }
});

// Ajustes: se guardan al cambiar cada campo.
$('#view').addEventListener('change', (ev) => {
  const t = ev.target;
  if (t.id === 'setMe' && t.value.trim()) { state.settings.me = t.value.trim(); persist(); }
  if (t.id === 'setPartner' && t.value.trim()) { state.settings.partner = t.value.trim(); persist(); }
  if (t.id === 'setSplit') { state.settings.defaultSplitMe = Number(t.value); persist(); }
  if (t.id === 'importFile' && t.files[0]) importBackup(t.files[0]);
});
$('#view').addEventListener('input', (ev) => {
  if (ev.target.id === 'setSplit') $('#setSplitLabel').textContent = splitText(Number(ev.target.value));
});
$('#view').addEventListener('submit', (ev) => {
  if (ev.target.id === 'addCardForm') {
    ev.preventDefault();
    const f = ev.target;
    const name = f.name.value.trim();
    const closingDay = parseInt(f.closingDay.value, 10);
    const dueDay = parseInt(f.dueDay.value, 10);
    const validDay = (d) => d >= 1 && d <= 31;
    if (!name) return alert('Poné un nombre para la tarjeta.');
    if (!validDay(closingDay) || !validDay(dueDay)) return alert('Los días de cierre y vencimiento van del 1 al 31.');
    state.settings.cards.push({ id: uid(), name, owner: f.owner.value, closingDay, dueDay });
    persist();
    return;
  }
  if (ev.target.id !== 'addCatForm') return;
  ev.preventDefault();
  const name = ev.target.cat.value.trim();
  if (!name) return;
  if (state.settings.categories.some((c) => c.toLowerCase() === name.toLowerCase())) return alert('Esa categoría ya existe.');
  state.settings.categories.push(name);
  persist();
});

function exportBackup() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `finanzas-backup-${toISODate(new Date())}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function importBackup(file) {
  try {
    const data = parseBackup(await file.text());
    if (!confirm(`Esto reemplaza todos los datos actuales por el backup (${data.expenses.length} gastos). ¿Seguir?`)) return;
    state = data;
    persist();
  } catch (e) {
    alert('No pude leer el backup: ' + e.message);
  }
}

// ---------- Login y sincronización ----------
const loginDlg = $('#loginDialog');
const loginForm = $('#loginForm');

loginForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = loginForm.querySelector('[type=submit]');
  $('#loginError').textContent = '';
  btn.disabled = true;
  try {
    await signIn(loginForm.email.value.trim(), loginForm.password.value);
    loginForm.password.value = '';
    loginDlg.close();
    await boot();
  } catch (e) {
    $('#loginError').textContent = e.message || 'No pude entrar. Revisá la conexión.';
  } finally {
    btn.disabled = false;
  }
});
// El login no se puede cerrar con Escape: sin sesión no hay datos.
loginDlg.addEventListener('cancel', (ev) => ev.preventDefault());

const STATUS_TEXT = { saving: 'Guardando…', saved: 'Guardado', offline: 'Sin conexión · se sube después', local: '' };
onSyncStatus((s) => {
  const el = $('#syncStatus');
  el.textContent = STATUS_TEXT[s] ?? '';
  el.dataset.state = s;
});

onRemoteConflict(async () => {
  alert('Hubo cambios desde otro dispositivo. Traigo la versión más nueva; revisá si falta lo último que cargaste.');
  state = await loadState();
  render();
});

window.addEventListener('online', () => retryPending(() => state));
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !user) return;
  if (hasPending()) { retryPending(() => state); return; }
  // Al volver a la app, trae cambios hechos desde otro dispositivo.
  if (!document.querySelector('dialog[open]')) { state = await loadState(); render(); }
});

async function boot() {
  render();
  if (!CLOUD) return;
  try {
    user = await getUser();
  } catch {
    $('#syncStatus').textContent = 'Sin conexión';
    return; // sin red: seguimos con la copia local
  }
  if (!user) { loginDlg.showModal(); return; }
  state = await loadState();
  render();
}

if ('serviceWorker' in navigator && !TEST_MODE && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot();
