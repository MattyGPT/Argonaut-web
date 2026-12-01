import { OPERATION_SEEDS, RESCUE_BRIEFING, RESCUE_RULES, operationExtraction, operationFieldFleet, operationResultExplanation } from '../game/operations.js';

const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const names = (ships) => ships.length ? ships.map((ship) => escape(ship.name)).join(', ') : 'None';
const liveHull = (game, id) => [...game.ships, ...game.operation.extracted].find((ship) => ship.id === id);

/**
 * Actual final condition of the returned hulls. `finishOperation` froze identity
 * only — `snapshotShip` keeps no shields, crew or systems — so the debrief joins
 * those snapshots back to the hulls still held in `operation.extracted` or left
 * in the field. A hull that is gone reports no condition rather than a
 * reconstructed one: the operation records no entering state, so nothing here
 * can claim a change it did not observe.
 */
const debriefHulls = (game, result) => result.returned.map((snapshot) => {
  const ship = liveHull(game, snapshot.id);
  const disabled = ship ? Object.entries(ship.systems ?? {}).filter(([, units]) => units === 0).map(([system]) => system) : [];
  const attention = [
    disabled.length ? `disabled ${disabled.join(', ')}` : null,
    ship && ship.shields === 0 ? 'no shield power' : null,
  ].filter(Boolean);
  return { name: snapshot.name, attention, condition: ship ? `shields ${ship.shields}, crew ${ship.crew}` : null };
});

/**
 * Outcome first, then hulls, then the damage that needs a decision, with the
 * flat statistics collapsed. Read-only presentation: no captain decision, no
 * simulation, report, save or RNG write.
 */
const debriefMarkup = (game, op, result) => {
  const hulls = debriefHulls(game, result);
  const needing = hulls.filter((hull) => hull.attention.length);
  const settled = hulls.filter((hull) => !hull.attention.length);
  const condition = (hull) => `${escape(hull.name)}${hull.condition ? ` (${escape(hull.condition)})` : ''}`;
  return `<div class="operation-debrief"><h3>${result.primary === 'success' ? 'Sentinel recovered' : 'Rescue unsuccessful'}</h3>
      <p class="operation-result-reason">${escape(operationResultExplanation(game))}</p>
      <p>Returned: ${names(result.returned)}. Left behind: ${names(result.abandoned)}. Lost: ${names(result.lost)}.</p>
      <p>Optional prize: ${result.prizeRecovered ? 'recovered' : 'not recovered'}. Fleet survival: ${result.fleetSurvived ? 'mobile hull returned' : 'no mobile hull returned'}.</p>
      ${needing.length ? `<div class="operation-debrief-attention"><h4>Damage needing attention</h4>
      <ul>${needing.map((hull) => `<li><strong>${escape(hull.name)}</strong> — ${escape(hull.attention.join('; '))}${hull.condition ? ` (${escape(hull.condition)})` : ''}</li>`).join('')}</ul>
      <p>No repair is available in the field: the beacon supplies none, and this operation fields no dockyard.</p></div>`
    : hulls.length ? `<p class="operation-debrief-clear">No returned hull has a disabled system or lost shield power.</p>` : ''}
      <details class="operation-debrief-detail" id="operation-debrief-detail"><summary>Condition and towing detail</summary>
      <p>Confirmed towing: ${Object.entries(op.assists).map(([id, amount]) => `${escape(liveHull(game, id)?.name ?? id)} ${amount.toFixed(1)} units`).join(', ') || 'None'}.</p>
      ${settled.length ? `<p>Returned needing no attention: ${settled.map(condition).join(', ')}.</p>` : ''}
      </details></div>`;
};

export const operationPanelMarkup = (game) => {
  const op = game.operation;
  const result = op.result;
  const orders = [...Object.entries(op.rescueReports ?? {}), ...Object.entries(op.recoveryReports ?? {})].map(([id, report]) => {
    const ship = [...game.ships, ...op.extracted].find((s) => s.id === id);
    return `<li><strong>${escape(ship?.name ?? id)} — ${escape(report.phase)}</strong>: ${escape(report.reason)} Target: ${report.targetId === op.prizeId ? 'Wayfarer' : 'Sentinel'}. Exit: ${op.exit.x}, ${op.exit.y}.</li>`;
  });
  for (const [id, order] of Object.entries(game.pendingOrders ?? {})) if (['rescue', 'recover'].includes(order.type)) {
    orders.push(`<li>${escape(game.ships.find((s) => s.id === id)?.name ?? id)} — ${order.type === 'recover' ? 'Recover prize' : 'Rescue'} order in radio transit; delivery next stardate.</li>`);
  }
  const objective = result ? result.primary === 'success' ? 'Operation complete: Sentinel recovered.' : 'Operation ended: Sentinel was not recovered.'
    : op.primary === 'secured' ? 'Sentinel is safe. Bring your remaining ships home.' : op.primary === 'pending'
      ? op.elapsed >= op.deadline ? `Rescue is still possible! Bring Sentinel home before final evacuation at ${op.withdrawalDeadline}.`
        : 'Maintain tow on Sentinel and bring the pair to the beacon at 38, 160. Recover Wayfarer only if you can afford the detour.'
      : 'The rescue window is closed or Sentinel is lost. Extract the surviving fleet.';
  const recent = op.facts.filter((entry) => entry.kind === 'operation-notice').at(-1)?.message;
  const extraction = operationExtraction(game);
  const lastDeparture = !result && op.primary === 'pending' && extraction.ready.length
    && !operationFieldFleet(game).some((ship) => ship.id !== op.targetId && !extraction.ready.includes(ship))
    && !extraction.ready.some((ship) => ship.id === op.targetId);
  return `<div class="operation-heading"><h2>Rescue at the Belt <span class="mode-badge">PLAYTEST PROTOTYPE</span></h2>
    <span>Elapsed ${op.elapsed} · ${op.revision === 1 && result ? 'Previous rescue deadline' : 'On-time target'} ${op.deadline} · Final evacuation ${op.withdrawalDeadline}</span></div>
    <p class="operation-objective" role="status">${objective}</p>
    ${orders.length ? `<div class="operation-orders" aria-label="Operation order progress"><ul>${orders.join('')}</ul></div>` : ''}
    ${!result ? `${op.rulesUpdated ? '<p class="operation-warning">Prototype rules updated: the stardate-16 target no longer prevents a late rescue, and maintained pairs evacuate together.</p>' : ''}
      ${extraction.ready.length ? `<p>Ready to evacuate: ${names(extraction.ready)}. These ships will depart if still eligible after combat.</p>` : ''}
      ${extraction.linked.length ? `<p class="operation-warning" role="status">Linked evacuation: ${names(extraction.linked)} will leave together if the maintained tow survives combat.</p>` : ''}
      ${extraction.heldTugs.length ? `<p class="operation-warning" role="status">${names(extraction.heldTugs)} stays on station: Sentinel is still outside extraction or ineligible. Establish Maintain tow for linked evacuation, or continue single pulls until Sentinel enters the ring.</p>` : ''}
      ${op.primary === 'pending' && op.withdrawalDeadline - op.elapsed <= 3 ? `<p class="operation-warning" role="alert">${op.withdrawalDeadline - op.elapsed} turns remain to recover Sentinel and evacuate. Elapsed ${op.withdrawalDeadline} is the final departure.</p>` : ''}
      ${lastDeparture ? '<p class="operation-warning" role="status">Your last command ship is about to evacuate without Sentinel. Move it outside the ring or finish the rescue before advancing the turn; otherwise the mission will fail.</p>' : ''}` : ''}
    <div class="operation-meta-row"><p>Evacuated through beacon (removed from map): ${names(op.extracted)}${recent ? ` · ${escape(recent)}` : ''}</p>
    <details><summary>Briefing and prototype rules</summary><p>${RESCUE_BRIEFING}</p><p>${RESCUE_RULES}</p>
    <p class="operation-extraction">A maintained pair evacuates together when either ship enters the beacon. Departure happens after combat resolves. Rescue remains possible through elapsed stardate ${op.withdrawalDeadline}.</p>
    <p>${(op.briefingPoints ?? []).map((point) => `${escape(point.label)}: ${point.x}, ${point.y}`).join(' · ')}. Diamond labels mark initial intelligence, not live ship positions.</p>
    <p>Select Sentinel → Maintain tow once, then use Engines or map movement toward the beacon. Tow speed is limited by engines and tractor power; the console and Engines preview show both destinations. Either linked ship entering the ring brings both home. Keep the tow attached for evacuation. Single pull toward extraction remains available for precise repositioning after releasing the maintained tow. Use Fleet orders → Withdraw for your other captains.</p>
    <p>To delegate: select another friendly captain (for example Bulwark) → Rescue Sentinel. The captain approaches, connects once, and hauls both ships through extraction using normal turns. An unconfigured tug switches to balanced reactor power on delivery; your manual allocations are preserved. Keep commanding your own ship and advance turns normally. Progress and blockers appear above. Replace the tug’s order with Hold or Withdraw to cancel; a radio-delayed replacement takes effect on delivery. Select another captain → Recover prize to investigate Wayfarer, board with up to 10 crew (leaving at least one aboard), and send both ships independently to the beacon. Capture is not recovery: Wayfarer must actually extract. The prize crew slows its engines normally. Cancelling the captain does not undo a crew transfer or cancel the prize’s own Withdraw order; select Wayfarer to change that order. Damaged engines require repair or a manual tow.</p></details></div>
    ${result ? debriefMarkup(game, op, result) : ''}
    <div class="operation-controls"><button class="secondary tiny" data-operation-action="overview">Overview</button>
    <button class="secondary tiny" data-operation-action="follow">Follow command</button>
    ${!result ? '<button class="secondary tiny" data-operation-action="end">End operation…</button>' : ''}
    <label>Variation <select id="operation-seed">${OPERATION_SEEDS.map((seed, i) => `<option value="${seed}"${seed === op.seed ? ' selected' : ''}>${i === 0 ? 'Reference' : `Variation ${i + 1}`}</option>`).join('')}</select></label>
    <button class="secondary tiny" data-operation-action="retry">Start variation / retry…</button>
    <button class="tiny" data-operation-action="return">Return to previous game${result ? '' : '…'}</button></div>`;
};
