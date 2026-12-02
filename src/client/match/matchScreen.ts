import * as THREE from 'three';
import { CARD_DEFS, faceOf, type Card, type CardType } from '../../shared/cards';
import type { Action, GameEvent, GameMode, PendingInfo, PlayerId, PlayerStats, PlayResult, SeatInfo, SyncInfo } from '../../shared/types';
import type { App, Screen } from '../app';
import { audio } from '../audio/audio';
import type { Pickable } from '../core/picker';
import { clamp, damp, ease, tweens } from '../core/tween';
import type { OnlineSession } from '../net/online';
import { LocalTransport, WsTransport, type Transport } from '../net/transport';
import type { Nav } from '../screens/menus';
import { h, icon } from '../ui/dom';
import { toast } from '../ui/hud';
import { profile } from '../ui/profile';
import { lookFromProfile } from '../cosmetics/apply';
import { makeText, type Station } from '../world/tavern';
import { STAGE } from '../world/stage';
import { paint } from '../gfx/textures';
import { attention, clearAttention } from '../ui/attention';
import { FONT3D } from '../world/fonts3d';
import { CardMesh } from './cardMesh';
import { Fx } from './fx';
import { HandView } from './handView';
import { flyCurve, liftOut, settle, streak } from './motion';
import { showResults } from './results';
import { DECK_S, drawMace, Q_FACE_PLAYER, Q_FLAT_DOWN, Q_FLAT_UP, TableView, TEAM_COLORS } from './tableView';

type XForm = { p: THREE.Vector3; q: THREE.Quaternion; s: number };
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

export interface MatchOptions {
  mode: GameMode;
  rivals?: number;
  rivalIndex?: number;
  /** Watch a table of bots instead of playing. */
  spectate?: boolean;
  /** An online table (the server runs the match). */
  online?: OnlineSession;
}

type AimKind = { kind: 'play'; card: Card; effect: CardType } | { kind: 'misdirect'; card: Card };

const HOSTILE: CardType[] = ['bounty', 'warband', 'pickpocket', 'mistletoe'];

/**
 * Your seat's view for k rivals. Low and close at small tables (the table and the room feel big); at four to six
 * players the equally spaced seats reach round beside you, so the eyes sit further back and higher with a wider lens
 * until your neighbours are in frame too (no head turning needed).
 */
function seatStation(k: number): Station {
  if (k <= 1) return { pos: V(3.02, 1.36, 0.6), target: V(5.8, 0.46, 0.6), look: [0.45, 0.14, 0.06], fov: 50 };
  if (k === 2) return { pos: V(3.0, 1.4, 0.6), target: V(5.8, 0.46, 0.6), look: [0.55, 0.14, 0.06], fov: 51 };
  if (k === 3) return { pos: V(2.7, 1.52, 0.6), target: V(5.65, 0.46, 0.6), look: [0.5, 0.14, 0.06], fov: 52 };
  if (k === 4) return { pos: V(2.45, 1.64, 0.6), target: V(5.5, 0.48, 0.6), look: [0.4, 0.14, 0.06], fov: 54 };
  return { pos: V(2.22, 1.76, 0.6), target: V(5.4, 0.5, 0.6), look: [0.34, 0.14, 0.06], fov: 56 };
}

/** Looking down on the table to pick a mark. */
function aimStation(k: number): Station {
  if (k <= 1) return { pos: V(3.4, 2.05, 0.6), target: V(5.25, 0.82, 0.6), look: [0.06, 0.04], fov: 52 };
  if (k === 2) return { pos: V(3.05, 2.65, 0.6), target: V(4.75, 0.5, 0.6), look: [0.06, 0.04], fov: 60 };
  return { pos: V(2.75, 3.0, 0.6), target: V(4.55, 0.45, 0.6), look: [0.06, 0.04], fov: 62 };
}
/** Animation speed in a match: the host's event times (DUR) are about three quarters of what the animations were made for. */
const MATCH_SPEED = 1.33;

export class MatchScreen implements Screen {
  readonly app: App;
  private t!: Transport;
  readonly table: TableView;
  readonly hand: HandView;
  readonly fx: Fx;
  me: PlayerId = '';
  seats: SeatInfo[] = [];
  private queue: GameEvent[] = [];
  processing = false;
  sync: SyncInfo | null = null;
  current: PlayerId | null = null;
  private turnsLeft = 1;
  phase: 'intro' | 'turn' | 'reaction' | 'scry' | 'rescue' | 'hide' | 'give' | 'over' = 'intro';
  pending: PendingInfo | null = null;
  private pendingMesh: CardMesh | null = null;
  private claims: Array<{ player: PlayerId; mesh: CardMesh }> = [];
  doomMesh: CardMesh | null = null;
  doomed: PlayerId | null = null;
  give: { from: PlayerId; to: PlayerId } | null = null;
  private scryMeshes: CardMesh[] = [];
  aiming: AimKind | null = null;
  private windowEnd = 0;
  private windowLen = 1;
  private turnEnd = 0;
  private turnLen = 0;
  private rescueEnd = 0;
  private giveEnd = 0;
  private picks = new Map<CardMesh, () => void>();
  private staticPicks: Array<() => void> = [];
  private aimPicks: Array<() => void> = [];
  result: { winner: PlayerId | null; winners: PlayerId[]; stats: Record<PlayerId, PlayerStats> } | null = null;
  private disposed = false;
  private leaving = false;
  /** Online: events still to replay instantly (rebuilding the match after a reload). */
  private replayLeft = 0;
  private started = false;
  private restarting = false;
  private offSession: (() => void) | null = null;
  /** What the scene held before this match (anything else is ours to remove on dispose). */
  private sceneBefore: Set<THREE.Object3D>;
  private tableStation: Station;
  private aimStation: Station;
  /** Rivals the seat view is framed for. */
  private rivalsShown: number;

  /** The table closed up (or you now watch from someone's chair): frame the view for the players still round it. */
  private refit(): void {
    const k = [...this.table.seats.values()].filter((v) => !v.gone && !v.watched).length;
    if (k === this.rivalsShown || k < 1) return;
    this.rivalsShown = k;
    this.tableStation = seatStation(k);
    this.aimStation = aimStation(k);
    if (!this.aiming) void this.app.rig.glide(this.tableStation, 1.1, 0.1);
  }
  readonly opts: MatchOptions;
  /** Rivals slain while the player was still alive. */
  outlasted = 0;
  myScried = 0;
  myMarked = 0;
  private iAmDead = false;
  /** When the host will take actions again (its event times, on this clock). */
  private hostFreeAt = 0;
  // UI
  readonly ui: HTMLElement;
  private hintEl: HTMLElement;
  private previewEl: HTMLElement;
  private previewImg: HTMLImageElement;
  private previewTitle: HTMLElement;
  private previewText: HTMLElement;
  private actionEl: HTMLElement;
  private countdownEl: HTMLElement;
  private badgeEl: HTMLElement;
  /** The reaction ("Nope") countdown: a ring above your hand. */
  private nopeEl: HTMLElement;
  private nopeArc: SVGCircleElement;
  private nopeNum: HTMLElement;
  private statusEl: HTMLElement;
  private hideUi: HTMLElement | null = null;
  private previewLock = 0;
  private hintTimer: number | null = null;
  // Tutorial
  private tut: boolean;
  private tutStep = 0;
  private hoveredOnce = false;
  private keyHandler: (e: KeyboardEvent) => void;

  constructor(readonly nav: Nav, opts: MatchOptions | GameMode) {
    this.opts = typeof opts === 'string' ? { mode: opts } : opts;
    const mode = this.opts.mode;
    this.app = nav.app;
    this.tut = mode === 'tutorial';
    const app = this.app;
    const tv = app.tavern;
    const k = this.opts.spectate ? Math.max(2, Math.min(5, this.opts.rivals ?? 4)) : mode === 'tutorial' || mode === 'ranked' ? 1 : mode === 'teams' ? ((this.opts.rivals ?? 3) >= 5 ? 5 : 3) : Math.max(1, Math.min(5, this.opts.rivals ?? 1));
    this.tableStation = seatStation(k);
    this.aimStation = aimStation(k);
    this.rivalsShown = k;
    // Opening shot: high above the table, then settle into the seat.
    app.rig.snap({ pos: V(3.4, 3.2, 2.6), target: V(4.6, 0.8, 0.4), look: [0.05, 0.03], fov: 55 });
    app.rig.lookScale = 1;
    this.sceneBefore = new Set(app.gfx.scene.children);
    app.gfx.scene.add(app.gfx.camera);
    nav.hud.showProfile(false);
    nav.hud.showLeave(true);
    nav.hud.onLeave = () => this.leave();

    this.table = new TableView(app);
    tv.setFestive(mode === 'winter');
    this.hand = new HandView(app.gfx.camera, app.cards);
    this.fx = new Fx(tv.glowTex);
    app.gfx.scene.add(this.fx.group);

    // ---- UI
    this.hintEl = h('div', { class: 'hint out' });
    this.previewTitle = h('h3');
    this.previewImg = h('img', { alt: '', draggable: 'false' }) as HTMLImageElement;
    this.previewText = h('p');
    this.previewEl = h('div', { class: 'preview out' }, this.previewTitle, this.previewImg, this.previewText);
    this.actionEl = h('div', { style: 'position:absolute;left:50%;bottom:6vh;transform:translateX(-50%);' });
    this.countdownEl = h('div', { class: 'countdown' });
    this.badgeEl = h('div', { class: 'status-rack' });
    this.nopeEl = h('div', {
      class: 'nope-timer',
      html: `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="44" class="bg"/><circle cx="50" cy="50" r="44" class="arc" pathLength="100" transform="rotate(-90 50 50)"/></svg><b></b>`,
    });
    this.nopeArc = this.nopeEl.querySelector('.arc') as SVGCircleElement;
    this.nopeNum = this.nopeEl.querySelector('b') as HTMLElement;
    this.statusEl = h('div', { class: 'status-strip' });
    this.ui = h('div', { class: 'layer' }, this.statusEl, this.hintEl, this.previewEl, this.actionEl, this.countdownEl, this.badgeEl, this.nopeEl);
    nav.layer.append(this.ui);

    this.staticPicks.push(
      nav.picker.add({
        object: this.table.deckHit,
        priority: 2,
        onHover: (on) => on && this.canDraw() && audio.play('hover', { vol: 0.6 }),
        onClick: () => this.tryDraw(),
        enabled: () => !this.aiming,
      }),
      nav.picker.add({
        object: this.table.selfMarker,
        priority: 0,
        enabled: () => !!this.aiming && this.table.selfMarkerOn,
        onHover: (on) => (this.table.selfMarkerHover = on ? 1 : 0),
        onClick: () => this.confirmTarget(this.me),
      })
    );

    this.keyHandler = (e) => {
      if (e.key === 'Escape' && this.aiming) this.cancelAim();
      if ((e.key === 'd' || e.key === ' ') && !this.aiming) this.tryDraw();
      if (this.spectateEl && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) this.spectateNext(e.key === 'ArrowLeft' ? -1 : 1);
    };
    addEventListener('keydown', this.keyHandler);
    app.gfx.renderer.domElement.addEventListener('contextmenu', this.onContext);

    const online = this.opts.online;
    this.t = online
      ? new WsTransport(online)
      : new LocalTransport({ mode, playerName: profile.name, rivals: k, rivalIndex: this.opts.rivalIndex, look: lookFromProfile(), spectate: this.opts.spectate });
    this.me = this.t.me;
    this.t.onEvent((ev, replay) => {
      if (ev.e === 'start' && this.started) {
        // A new round began at this online table while the results were showing: sit down afresh.
        if (!this.restarting) {
          this.restarting = true;
          this.nav.startMatch({ ...this.opts });
        }
        return false;
      }
      if (ev.e === 'start') this.started = true;
      if (replay) this.replayLeft++;
      // The host's own timeline: it takes no action until this event's time has passed.
      else this.hostFreeAt = Math.max(this.hostFreeAt, performance.now()) + ev.dur;
      this.queue.push(ev);
      void this.pump();
      return true;
    });
    if (online) this.watchSession(online);

    void (async () => {
      tv.setLightLevel(1);
      await tweens.to(0.9, (q) => (app.gfx.grade.u('uFade').value = 1 - q), { ease: ease.outCubic });
      audio.startMusic();
      this.t.start();
    })();
  }

  /** Online: connection state, other players dropping out and coming back, the table closing. */
  private watchSession(s: OnlineSession): void {
    const chip = h('div', { class: 'net-chip out' }, 'The connection wavers… reconnecting');
    this.ui.append(chip);
    this.offSession = s.on({
      state: (st) => chip.classList.toggle('out', st !== 'reconnecting'),
      presence: (id, connected, graceMs) => {
        if (id === this.me || this.phase === 'over') return;
        this.clearAway(id);
        if (connected) toast(this.nav.layer, `${this.nameOf(id)} is back`);
        else this.showAway(id, graceMs ?? 30_000);
      },
      error: (m) => toast(this.nav.layer, m),
      closed: (m) => {
        if (this.disposed || this.restarting) return;
        if (m) toast(this.nav.layer, 'You left the table', m);
        this.leave();
      },
    });
  }

  /** Players who dropped out mid-match: a countdown until their seat is forfeited. */
  private away = new Map<PlayerId, { el: HTMLElement; timer: number }>();
  private awayEl: HTMLElement | null = null;

  private showAway(id: PlayerId, ms: number): void {
    if (!this.awayEl) this.ui.append((this.awayEl = h('div', { class: 'away-stack' })));
    const until = performance.now() + ms;
    const el = h('div', { class: 'away-chip' });
    const draw = () => {
      const s = Math.max(0, Math.ceil((until - performance.now()) / 1000));
      el.textContent = `${this.nameOf(id)} lost their connection · ${s}s to return`;
      if (s <= 0) this.clearAway(id);
    };
    draw();
    this.away.set(id, { el, timer: window.setInterval(draw, 250) });
    this.awayEl.append(el);
  }

  private clearAway(id: PlayerId): void {
    const a = this.away.get(id);
    if (!a) return;
    clearInterval(a.timer);
    a.el.remove();
    this.away.delete(id);
  }

  private onContext = (e: Event) => {
    e.preventDefault();
    if (this.aiming) this.cancelAim();
  };

  // ==================================================================== event pump

  private async pump(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    while (this.queue.length && !this.disposed) {
      const ev = this.queue.shift()!;
      // Rebuilding after a reload: show the match so far at once, silently.
      const instant = this.replayLeft > 0;
      if (instant) this.replayLeft--;
      tweens.instant = instant;
      audio.suppressed = instant;
      tweens.scale = MATCH_SPEED * (this.queue.length > 8 ? 2.6 : this.queue.length > 3 ? 1.6 : 1);
      try {
        await this.handle(ev);
      } catch (e) {
        console.error('event failed', ev.e, e);
      }
      this.applySync(ev.sync);
    }
    tweens.scale = 1;
    tweens.instant = false;
    audio.suppressed = false;
    this.processing = false;
    this.refreshAffordances();
  }

  private applySync(s: SyncInfo): void {
    this.sync = s;
    if (!this.doomMesh || this.phase !== 'rescue') this.table.setDeckCount(s.deck);
    this.table.setPlaques(s.deck > 0 ? s.handsInDeck / s.deck : 0, s.handsInDeck, s.alive.length);
    audio.tension = clamp(s.deck > 0 ? (s.handsInDeck / s.deck) * 2 : 0, 0, 1);
    for (const sv of this.table.seats.values()) sv.wardOn = s.wards.includes(sv.info.id) && sv.alive;
    this.hand.setLocked(s.lock?.type ?? null);
    this.updateStatus();
  }

  private updateStatus(): void {
    const s = this.sync;
    if (!s) return;
    const bits: string[] = [];
    this.renderRack();
    const myTeam = this.seats.find((x) => x.id === this.me)?.team;
    if (this.opts.spectate) bits.push('<span class="pill">👁 Spectating</span>');
    if (myTeam != null) bits.push(`<span class="pill team" style="border-color:${TEAM_COLORS[myTeam]}">Team ${myTeam === 0 ? 'Crimson' : 'Azure'}</span>`);
    this.statusEl.innerHTML = bits.join('');
  }

  isMe(id: PlayerId | null | undefined): boolean {
    return id === this.me;
  }

  nameOf(id: PlayerId | undefined): string {
    if (id === this.me) return 'You';
    return this.seats.find((s) => s.id === id)?.name ?? 'Someone';
  }

  private teamOf(id: PlayerId): number | undefined {
    return this.seats.find((s) => s.id === id)?.team;
  }

  private isFriend(id: PlayerId): boolean {
    if (id === this.me) return true;
    const t = this.teamOf(this.me);
    return t != null && t === this.teamOf(id);
  }

  // ==================================================================== geometry helpers

  camX(x: number, y: number, z: number, s = 1, faceAway = false): XForm {
    const cam = this.app.gfx.camera;
    cam.updateMatrixWorld();
    const p = V(x, y, -z).applyMatrix4(cam.matrixWorld);
    const q = cam.quaternion.clone();
    if (faceAway) q.multiply(new THREE.Quaternion().setFromAxisAngle(V(0, 1, 0), Math.PI));
    return { p, q, s };
  }

  fly(obj: THREE.Object3D, to: () => XForm, dur: number, o: { arc?: number; ease?: (k: number) => number; spin?: number } = {}): Promise<void> {
    const p0 = obj.position.clone();
    const q0 = obj.quaternion.clone();
    const s0 = obj.scale.x;
    return tweens.to(
      dur,
      (k) => {
        const t = to();
        obj.position.lerpVectors(p0, t.p, k);
        obj.position.y += Math.sin(k * Math.PI) * (o.arc ?? 0);
        obj.quaternion.slerpQuaternions(q0, t.q, k);
        if (o.spin) obj.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), Math.sin(k * Math.PI) * o.spin));
        obj.scale.setScalar(s0 + (t.s - s0) * k);
      },
      { ease: o.ease ?? ease.inOutCubic }
    );
  }

  newCard(card: Card | null, at: XForm, variant: 'table' | 'hand' = 'table'): CardMesh {
    const cm = new CardMesh(this.app.cards, card, variant);
    cm.root.position.copy(at.p);
    cm.root.quaternion.copy(at.q);
    cm.root.scale.setScalar(at.s);
    this.app.gfx.scene.add(cm.root);
    return cm;
  }

  private deckX(): XForm {
    return { p: this.table.deckTopWorld(), q: this.table.deckQuat(), s: DECK_S };
  }

  private seatHead(id: PlayerId): THREE.Vector3 {
    const sv = this.table.seat(id);
    if (!sv) return this.camX(0, 0, 0.5).p;
    return sv.figure.root.position.clone().add(V(0, 0.75, 0));
  }

  /** Body language: every other rival turns to look at a point (or back to the table). */
  private allLook(at: THREE.Vector3 | null, except?: PlayerId, lean = 0): void {
    for (const sv of this.table.seats.values()) {
      if (!sv.alive || sv.info.id === except) continue;
      sv.figure.lookToward(at);
      sv.figure.lean = lean;
    }
  }

  /** Pull a card out of a rival's hand (or make one at their hand) into the scene. */
  private takeFromSeat(id: PlayerId, card: Card | null): CardMesh {
    const sv = this.table.seat(id)!;
    let cm = card ? sv.hand.find((c) => c.card?.id === card.id) : undefined;
    if (cm) sv.hand.splice(sv.hand.indexOf(cm), 1);
    // We cannot see which card a rival picks: take one from anywhere in the row, as a person would.
    else if (sv.hand.length) cm = sv.hand.splice(Math.floor(Math.random() * sv.hand.length), 1)[0];
    if (!cm) cm = this.newCard(null, this.table.handSlot(id, 0, 1));
    if (card) cm.setCard(card);
    cm.face.visible = true; // hidden while it was held face down (see TableView.update)
    void this.table.layoutSeat(id, 0.25);
    return cm;
  }

  /** A card joins a seat's row: it arcs in to a spot in the row while the others make room, then settles. */
  private async giveToSeat(id: PlayerId, cm: CardMesh, dur = 0.55, trail?: THREE.ColorRepresentation): Promise<void> {
    const sv = this.table.seat(id)!;
    const n = sv.hand.length + 1;
    const at = sv.mate ? n - 1 : Math.floor(Math.random() * n);
    cm.setVariant('table');
    await Promise.all([
      flyCurve(cm.root, () => this.table.handSlot(id, at, n), dur, { lift: 0.22, trail: trail ? { fx: this.fx, color: trail } : undefined }),
      this.table.layoutSeat(id, Math.min(0.35, dur), at),
    ]);
    if (!sv.mate) cm.setCard(null);
    sv.hand.splice(at, 0, cm);
    void settle(cm.root, 0.008, 0.18);
  }

  /** The top card peels off the deck: its far edge lifts and it slides a little toward whoever takes it. */
  private peel(cm: CardMesh, toward: THREE.Vector3, dur = 0.2): Promise<void> {
    const p0 = cm.root.position.clone();
    const q0 = cm.root.quaternion.clone();
    const dir = toward.clone().sub(p0).setY(0).normalize();
    const axis = new THREE.Vector3(-dir.z, 0, dir.x);
    const tilt = new THREE.Quaternion();
    return tweens.to(dur, (k) => {
      cm.root.position.copy(p0).addScaledVector(dir, 0.05 * k).add(V(0, 0.035 * k, 0));
      cm.root.quaternion.copy(q0).premultiply(tilt.setFromAxisAngle(axis, -0.45 * Math.sin(k * Math.PI * 0.6)));
    }, { ease: ease.outCubic });
  }

  /** Hold still for a heartbeat with a faint tremble (the moment before a reveal). */
  private tremble(obj: THREE.Object3D, dur: number, amp = 0.0025): Promise<void> {
    const p0 = obj.position.clone();
    return tweens
      .to(dur, (k) => obj.position.copy(p0).add(V((Math.random() - 0.5) * amp * k, (Math.random() - 0.5) * amp * k, 0)), { ease: ease.linear })
      .then(() => {
        obj.position.copy(p0);
      });
  }

  private registerHandCard(cm: CardMesh): void {
    const p: Pickable = {
      object: cm.face,
      priority: -1,
      enabled: () => !this.aiming && !this.hideUi && this.hand.cards.includes(cm),
      onHover: (on) => {
        if (on) {
          this.hand.hovered = cm;
          if (cm.card) this.showPreview(cm.card);
          audio.play('hover', { vol: 0.5 });
          if (!this.hoveredOnce) {
            this.hoveredOnce = true;
            this.tutorial('hovered');
          }
        } else if (this.hand.hovered === cm) {
          this.hand.hovered = null;
          this.hidePreview();
        }
      },
      onClick: () => cm.card && this.onCardClick(cm.card),
    };
    this.picks.set(cm, this.nav.picker.add(p));
  }

  private unregister(cm: CardMesh): void {
    this.picks.get(cm)?.();
    this.picks.delete(cm);
    if (this.hand.hovered === cm) {
      this.hand.hovered = null;
      this.hidePreview();
    }
  }

  addToHand(cm: CardMesh): void {
    this.hand.add(cm);
    this.registerHandCard(cm);
  }

  takeFromHand(id: number): CardMesh | null {
    const cm = this.hand.find(id);
    if (!cm) return null;
    this.unregister(cm);
    return this.hand.take(id, this.app.gfx.scene);
  }

  /** Where a card leaves from / goes to for a given player. */
  private takeFrom(player: PlayerId, card: Card | null): CardMesh {
    if (this.isMe(player)) {
      const cm = card ? this.takeFromHand(card.id) : null;
      if (cm) return cm;
      return this.newCard(card, this.camX(0, -0.2, 0.55, 1));
    }
    return this.takeFromSeat(player, card);
  }

  // ==================================================================== UI helpers

  showPreview(card: Card | CardType, lockMs = 0, extra?: string): void {
    const type = typeof card === 'string' ? card : card.type;
    const d = CARD_DEFS[type];
    this.previewTitle.textContent = d.name;
    this.previewImg.src = this.app.cards.urls[type];
    let text = d.text;
    if (type === 'glass' && this.sync?.last) text = `Copies the last card played: ${CARD_DEFS[this.sync.last].name}.` + (this.sync.last === 'angel' ? ' It can save you from the Hooded Hand!' : '');
    if (this.sync?.lock?.type === type) text = `Shackled for ${this.sync.lock.turns} more turn${this.sync.lock.turns === 1 ? '' : 's'}. ` + text;
    this.previewText.textContent = extra ?? text;
    this.previewEl.classList.remove('out');
    if (lockMs) this.previewLock = performance.now() + lockMs;
  }

  hidePreview(): void {
    if (performance.now() < this.previewLock) {
      setTimeout(() => !this.hand.hovered && this.hidePreview(), this.previewLock - performance.now() + 20);
      return;
    }
    this.previewEl.classList.add('out');
  }

  hint(html: string | null, ms = 0): void {
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.hintTimer = null;
    if (!html) {
      this.hintEl.classList.add('out');
      return;
    }
    const show = () => {
      this.hintEl.innerHTML = html;
      this.hintEl.classList.remove('out');
    };
    if (!this.hintEl.classList.contains('out')) {
      this.hintEl.classList.add('out');
      setTimeout(show, 220);
    } else show();
    if (ms) this.hintTimer = window.setTimeout(() => this.hintEl.classList.add('out'), ms);
  }

  banner(text: string, color?: string): void {
    if (tweens.instant) return;
    const el = h('div', { class: 'banner-title', style: color ? `color:${color};text-shadow:0 0 30px ${color}99,0 4px 0 #1a0a04` : '' }, text);
    this.ui.append(el);
    setTimeout(() => el.remove(), 2600);
  }

  private action(label: string | null, fn?: () => void): void {
    this.actionEl.replaceChildren();
    if (!label) return;
    const b = h('button', { class: 'action-btn' }, label);
    b.addEventListener('click', () => {
      audio.play('click');
      fn?.();
    });
    this.actionEl.append(b);
  }

  /** Turns each player will take: the current player's turns left; anyone else 1, or more with a Bounty on them. */
  private owed = new Map<PlayerId, number>();
  private refreshTurns(): void {
    for (const s of this.seats) {
      // The mace only shows when someone has two turns or more to take.
      const owed = s.id === this.current ? this.turnsLeft : (this.owed.get(s.id) ?? 1);
      const n = owed >= 2 ? owed : 0;
      if (this.isMe(s.id)) this.setBadge(this.iAmDead ? 0 : n);
      else this.table.setBadge(s.id, this.table.seat(s.id)?.alive ? n : 0);
    }
  }

  /** Your turns still to take, on the mace beside your hand (0: none). */
  private setBadge(turns: number): void {
    this.myTurns = turns;
    this.renderRack();
  }
  private myTurns = 0;
  private rackKey = '';
  private shackleEl: HTMLElement | null = null;

  /**
   * Your status effects at the top right of your hand: the turns you owe (a mace), a shackled card (the card itself,
   * small, chained over, with the turns the chains still hold) and a ward.
   */
  private renderRack(): void {
    const lock = this.sync?.lock ?? null;
    const ward = !!this.sync?.wards.includes(this.me) && !this.iAmDead;
    const turns = this.iAmDead ? 0 : this.myTurns;
    const key = `${turns}|${lock ? lock.type + lock.turns : ''}|${ward}`;
    if (key === this.rackKey) return;
    this.rackKey = key;
    const items: HTMLElement[] = [];
    this.shackleEl?.remove();
    this.shackleEl = null;
    if (turns > 0) {
      const c = h('canvas', { class: 'rack-mace', width: '128', height: '128', title: turns === 1 ? '1 turn to take' : `${turns} turns to take` }) as HTMLCanvasElement;
      drawMace(c.getContext('2d')!, 128, 128, turns);
      items.push(c);
    }
    if (lock) {
      this.shackleEl = h(
        'div',
        { class: 'rack-card shackle', title: `${CARD_DEFS[lock.type].name} is shackled` },
        h('img', { src: this.app.cards.urls[lock.type], alt: '', draggable: 'false' }),
        h('div', { class: 'chains', html: CHAINS_SVG }),
        h('b', {}, String(lock.turns))
      );
      this.ui.append(this.shackleEl);
    }
    if (ward) items.push(h('div', { class: 'rack-ward', title: 'You are warded', html: WARD_SVG }));
    this.badgeEl.replaceChildren(...items);
  }

  // ==================================================================== affordances & input

  idle(): boolean {
    return !this.processing && this.queue.length === 0 && !this.disposed;
  }

  canDraw(): boolean {
    return this.idle() && this.phase === 'turn' && this.isMe(this.current) && !this.aiming;
  }

  private locked(t: CardType): boolean {
    // A Staged Brawl is chained along with the Tavern Brawl it passes for.
    return this.sync?.lock?.type === faceOf(t);
  }

  private canReact(): boolean {
    return this.phase === 'reaction' && !!this.pending;
  }

  private refreshAffordances(): void {
    this.table.deckGlowTarget = this.canDraw() ? 1 : 0;
    this.hand.highlight.clear();
    const mark = (t: CardType) => this.hand.cards.forEach((c) => c.card?.type === t && !this.locked(t) && this.hand.highlight.add(c.card.id));
    if (this.phase === 'rescue' && this.isMe(this.doomed)) {
      mark('angel');
      if (this.sync?.last === 'angel') mark('glass');
      // The cards that can save you glow white; the rest go dark.
      this.hand.spotlight = new Set(this.hand.highlight);
    } else this.hand.spotlight = null;
    if (this.phase === 'give' && this.give?.from === this.me) this.hand.cards.forEach((c) => c.card && this.hand.highlight.add(c.card.id));
    const p = this.pending;
    if (this.canReact() && p) {
      const againstUs = p.target != null && this.isFriend(p.target) && !this.isFriend(p.player) && HOSTILE.includes(p.effect) && !p.cancelled;
      const ourCancelled = p.cancelled && this.isFriend(p.player);
      if (againstUs || ourCancelled) {
        mark('parry');
        mark('breath');
      }
      if (againstUs) mark('misdirect');
    }
  }

  private async tryDraw(): Promise<void> {
    if (!this.canDraw()) return;
    this.table.deckGlowTarget = 0;
    audio.play('click', { vol: 0.5 });
    const r = await this.sendSoon({ t: 'draw' });
    if (!r.ok) this.refreshAffordances();
  }

  /**
   * Send an action; if the table is still busy finishing the last event (animations here end a hair before the host's
   * timing), try again a moment later instead of dropping a quick click.
   */
  private async sendSoon(a: Action): Promise<PlayResult> {
    // Animations here run a little ahead of the host: wait the last few milliseconds rather than be refused.
    const wait = Math.min(1500, this.hostFreeAt - performance.now());
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
    for (let i = 0; ; i++) {
      const r = await this.t.send(a);
      if (r.ok || r.err !== 'busy' || i >= 5 || this.disposed) return r;
      await new Promise((res) => setTimeout(res, 50));
    }
  }

  private async onCardClick(card: Card): Promise<void> {
    const d = CARD_DEFS[card.type];
    if (this.locked(card.type)) return this.nudge(card, `${d.name} is shackled for now.`);
    // Hand a card over (Pickpocket).
    if (this.phase === 'give' && this.give?.from === this.me) {
      audio.play('click');
      await this.t.send({ t: 'give', cardId: card.id });
      return;
    }
    // Rescue (Angel, or a Looking Glass copying one).
    if (this.phase === 'rescue' && this.isMe(this.doomed)) {
      if (card.type === 'angel' || (card.type === 'glass' && this.sync?.last === 'angel')) {
        await this.t.send({ t: 'rescue', cardId: card.id });
        return;
      }
      return this.nudge(card, 'Only an Angel can save you now.');
    }
    if (card.type === 'angel') return this.nudge(card, 'The Angel only answers when the Hooded Hand comes for you.');
    // Reactions.
    if (d.timing === 'reaction') {
      if (!this.canReact() || !this.pending) return this.nudge(card, 'Play this the moment someone else plays a card.');
      if (card.type === 'misdirect') {
        const p = this.pending;
        if (!HOSTILE.includes(p.effect) || p.cancelled) return this.nudge(card, 'Nothing to misdirect.');
        const options = this.seats.filter((s) => s.id !== p.target && s.id !== this.me && this.sync?.alive.includes(s.id)).map((s) => s.id);
        if (!options.length) return this.nudge(card, 'Nobody else to blame.');
        if (options.length === 1) {
          await this.t.send({ t: 'react', cardId: card.id, targetId: options[0] });
          return;
        }
        void this.t.send({ t: 'hold' });
        this.enterAim({ kind: 'misdirect', card }, options, false);
        return;
      }
      if (card.type === 'privateer' && this.pending.player === this.me) return this.nudge(card, 'You cannot rob yourself.');
      await this.t.send({ t: 'react', cardId: card.id });
      return;
    }
    if (!this.idle() || this.phase !== 'turn') return this.nudge(card, 'Wait a moment…');
    if (d.timing === 'turn' && !this.isMe(this.current)) return this.nudge(card, 'It is not your turn.');
    if (!d.playable) return;
    let effect: CardType = card.type;
    if (card.type === 'glass') {
      const last = this.sync?.last;
      if (!last || ['hand', 'angel', 'glass', 'parry', 'breath', 'misdirect', 'privateer'].includes(last)) return this.nudge(card, 'Nothing worth copying yet.');
      effect = last;
    }
    if (CARD_DEFS[effect].targeted) {
      const alive = this.sync?.alive ?? [];
      let options: PlayerId[];
      let self = false;
      if (effect === 'aegis') {
        options = alive.filter((id) => id !== this.me && this.isFriend(id));
        self = true;
      } else options = alive.filter((id) => !this.isFriend(id));
      if (!options.length && !self) return this.nudge(card, 'Nobody to mark.');
      if (options.length === 1 && !self && this.seats.length > 2) {
        // Single choice: still let the player confirm by aiming (feels deliberate).
      }
      this.enterAim({ kind: 'play', card, effect }, options, self);
      return;
    }
    audio.play('click', { vol: 0.5 });
    const r = await this.sendSoon({ t: 'play', cardId: card.id });
    if (!r.ok) this.nudge(card, r.err === 'nothing to copy' ? 'Nothing worth copying yet.' : 'Not now.');
  }

  private nudge(card: Card, msg: string): void {
    const cm = this.hand.find(card.id);
    if (cm) {
      const x0 = cm.root.position.x;
      void tweens.to(0.35, (k) => (cm.root.position.x = x0 + Math.sin(k * Math.PI * 5) * 0.004 * (1 - k)), { ease: ease.linear });
    }
    if (!this.tut) this.hint(msg, 1800);
  }

  private enterAim(kind: AimKind, options: PlayerId[], self: boolean): void {
    this.aiming = kind;
    audio.play('whoosh', { vol: 0.6 });
    // Your cards slide right off the bottom of the screen: nothing in the way of the marks (your own place included).
    this.hand.lowered = 1.9;
    this.hand.hovered = null;
    this.hidePreview();
    this.table.setMarkers(options, self);
    this.app.rig.sway = 0.3;
    // Hold the view still while aiming: look-around used to slide the arrows out from under the pointer.
    this.app.rig.lookScale = 0;
    if (kind.kind === 'play') void this.app.rig.glide(this.aimStation, 0.75, 0.05);
    const what = kind.kind === 'misdirect' ? 'Choose who takes the blame.' : kind.effect === 'aegis' ? 'Choose who to ward.' : 'Choose your mark.';
    this.hint(what);
    this.tutorial('aim');
    for (const id of options) {
      const sv = this.table.seat(id)!;
      const onHover = (on: boolean) => (sv.markerHover = on ? 1 : 0);
      this.aimPicks.push(
        this.nav.picker.add({ object: sv.marker, priority: 0, enabled: () => !!this.aiming, onHover, onClick: () => this.confirmTarget(id) }),
        this.nav.picker.add({ object: sv.figure.root, priority: 0, enabled: () => !!this.aiming, onHover, onClick: () => this.confirmTarget(id) })
      );
    }
  }

  private exitAim(): void {
    const wasPlay = this.aiming?.kind === 'play';
    this.aiming = null;
    this.aimPicks.forEach((u) => u());
    this.aimPicks = [];
    this.table.setMarkers([], false);
    for (const sv of this.table.seats.values()) sv.markerHover = 0;
    this.table.selfMarkerHover = 0;
    this.hand.lowered = 0;
    this.app.rig.sway = 1;
    this.app.rig.lookScale = 1;
    if (wasPlay) void this.app.rig.glide(this.tableStation, 0.7, 0.05);
  }

  private cancelAim(): void {
    this.exitAim();
    this.hint(null);
  }

  private async confirmTarget(id: PlayerId): Promise<void> {
    const a = this.aiming;
    if (!a) return;
    this.exitAim();
    this.hint(null);
    audio.play('click');
    const r = a.kind === 'misdirect' ? await this.t.send({ t: 'react', cardId: a.card.id, targetId: id }) : await this.sendSoon({ t: 'play', cardId: a.card.id, targetId: id });
    if (!r.ok) this.hint('Too late.', 1500);
  }

  // ==================================================================== event handlers

  private async handle(ev: GameEvent): Promise<void> {
    const dur = ev.dur / 1000;
    switch (ev.e) {
      case 'start':
        return this.onStart(ev.seats);
      case 'deal':
        return this.onDeal(ev.to, ev.card, dur);
      case 'intro':
        return this.onIntro();
      case 'turn':
        return this.onTurn(ev.player, ev.turnsLeft, ev.ms, dur);
      case 'clock':
        if (ev.player === this.current) {
          this.turnLen = ev.ms;
          this.turnEnd = performance.now() + ev.ms;
        }
        return;
      case 'play':
        return this.onPlay(ev.player, ev.card, ev.effect, ev.target);
      case 'window':
        return this.onWindow(ev.ms);
      case 'parry':
        return this.onParry(ev.player, ev.card, ev.cancelled, ev.burned);
      case 'redirect':
        return this.onRedirect(ev.player, ev.card, ev.target);
      case 'privateer':
        return this.onPrivateer(ev.player, ev.card);
      case 'resolve':
        return this.onResolve(ev.player, ev.card, ev.effect, ev.cancelled, dur);
      case 'burn':
        return this.onBurn(ev.card);
      case 'copy':
        return this.onCopy(ev.player, ev.card);
      case 'pass':
        return this.onPass(ev.from, ev.to, ev.card);
      case 'scry':
        return this.onScry(ev.player, ev.cards, ev.ms, ev.count);
      case 'scryEnd':
        return this.onScryEnd();
      case 'shuffle':
        return this.onShuffle(ev.by);
      case 'reveal':
        return this.onReveal(ev.card);
      case 'givePrompt':
        return this.onGivePrompt(ev.from, ev.to, ev.ms);
      case 'steal':
        return this.onSteal(ev.from, ev.to, ev.card);
      case 'owed':
        return this.onOwed(ev.player, ev.by, ev.turnsLeft);
      case 'reverse':
        return this.onReverse(ev.dir, dur);
      case 'lock':
        return this.onLock(ev.player, ev.type, ev.turns);
      case 'unlock':
        return this.onUnlock(ev.type);
      case 'ward':
        return this.onWard(ev.player, ev.target);
      case 'warded':
        return this.onWarded(ev.target, ev.card);
      case 'retake':
        return this.onRetake(ev.player, ev.card);
      case 'swap':
        return this.onSwap(ev.a, ev.b, ev.handA, ev.handB);
      case 'draw':
        return this.onDraw(ev.player, ev.card, ev.bottom, dur);
      case 'doom':
        return this.onDoom(ev.player, ev.card, ev.ms, ev.hasAngel);
      case 'rescue':
        return this.onRescue(ev.player, ev.card);
      case 'hidePrompt':
        return this.onHidePrompt(ev.player, ev.ms);
      case 'hidden':
        return this.onHidden(ev.player, ev.position);
      case 'slain':
        return this.onSlain(ev.player);
      case 'over':
        return this.onOver(ev.winner, ev.winners, ev.stats);
    }
  }

  private async onStart(seats: SeatInfo[]): Promise<void> {
    this.seats = seats;
    this.table.setSeats(seats, this.me);
    this.table.setMyCharm(seats.find((x) => x.id === this.me)?.look?.charm);
    this.refreshTurns();
    const app = this.app;
    // Figures, chairs, cards and the clock bring new shaders: compile them now, in the background where the browser
    // can, instead of one by one in the middle of the camera's glide to the table.
    void app.gfx.renderer.compileAsync(app.gfx.scene, app.gfx.camera).catch(() => {});
    void app.rig.glide(this.tableStation, 2.2, 0.1);
    // Introduce everyone around the table.
    const others = seats.filter((s) => s.id !== this.me);
    for (let i = 0; i < others.length; i++) {
      const sv = this.table.seat(others[i].id)!;
      sv.name.scale.setScalar(0.01);
      setTimeout(() => {
        audio.play('ignite', { vol: 0.5 });
        void tweens.to(0.5, (k) => sv.name.scale.setScalar(Math.max(0.01, k)), { ease: ease.outBack });
        sv.figure.lookYaw = 0;
      }, 250 + i * (1400 / Math.max(1, others.length)));
    }
    this.updateStatus();
    if (this.opts.spectate) this.enterSpectate();
    await tweens.wait(1.6);
  }

  private async onDeal(to: PlayerId, card: Card | undefined, dur: number): Promise<void> {
    const from = this.deckX();
    const k = Math.min(1, dur / 0.56);
    if (this.isMe(to) && card) {
      const cm = this.newCard(card, from, 'hand');
      audio.play('deal', { vol: 0.8 });
      await this.fly(cm.root, () => this.camX(0, 0.0, 0.5, 1.05), 0.32 * k, { arc: 0.15, ease: ease.outCubic });
      await tweens.wait(0.08 * k);
      this.addToHand(cm);
    } else {
      const cm = this.newCard(null, from);
      audio.play('deal', { vol: 0.45 });
      const sv = this.table.seat(to)!;
      if (card && sv.mate) cm.setCard(card);
      const n = sv.hand.length + 1;
      await this.fly(cm.root, () => this.table.handSlot(to, n - 1, n), 0.42 * k, { arc: 0.12 });
      sv.hand.push(cm);
      void this.table.layoutSeat(to, 0.2);
    }
  }

  private async onIntro(): Promise<void> {
    this.phase = 'intro';
    audio.play('stinger', { vol: 0.45 });
    this.banner(this.opts.mode === 'winter' ? 'A Winter Feast. Mind the Hand.' : this.opts.mode === 'teams' ? 'Protect your own. Doom the rest.' : "Don't draw the Hooded Hand");
    await tweens.to(1.0, (k) => (this.app.rig.fovKick = -Math.sin(k * Math.PI) * 2.5));
    if (this.tut) this.hint('Every card you hold is real. Hover over one to read it.');
    await tweens.wait(1.1);
  }

  private async onTurn(player: PlayerId, turnsLeft: number, ms: number | null, dur: number): Promise<void> {
    const mine = this.isMe(player);
    const changed = this.current !== player;
    this.current = player;
    this.turnsLeft = turnsLeft;
    this.phase = 'turn';
    this.pending = null;
    this.give = null;
    this.turnLen = ms ?? 0;
    this.turnEnd = ms ? performance.now() + ms + dur * 1000 : 0;
    this.table.setSign(mine);
    this.table.setTurn(player, turnsLeft);
    if (mine && !tweens.instant) attention('Your turn');
    else clearAttention('Your turn');
    this.owed.delete(player);
    this.refreshTurns();
    this.tutorial('turn');
    await tweens.wait(dur);
  }

  private async onPlay(player: PlayerId, card: Card, effect: CardType, target?: PlayerId): Promise<void> {
    this.phase = 'reaction';
    this.pending = { player, card, effect, target, cancelled: false, burned: false };
    this.claims = [];
    const slot = this.table.pileSlot();
    let cm: CardMesh;
    const above = { p: slot.p.clone().add(V(0, 0.06, 0)), q: slot.q, s: slot.s * 1.06 };
    const slam = () => this.fly(cm.root, () => ({ p: slot.p, q: slot.q, s: slot.s }), 0.09, { ease: ease.inQuad }).then(() => {
      audio.play('place');
      this.app.rig.shake(0.01);
    });
    // On everyone's screen the played card rises out of the player's hand to float above the pile, facing you, with
    // its name beneath it; then it comes down on the pile.
    const show = (): XForm => ({ p: this.showcasePos(), q: this.app.gfx.camera.quaternion.clone(), s: 1.55 });
    const name = card.type === 'glass' ? `${CARD_DEFS.glass.name} · ${CARD_DEFS[effect].name}` : CARD_DEFS[card.type].name;
    if (this.isMe(player)) {
      cm = this.takeFrom(player, card);
      cm.setVariant('pile');
      audio.play('swish');
      await flyCurve(cm.root, show, 0.42, { lift: 0.12, roll: 0.3, trail: { fx: this.fx, color: '#ffd08a' } });
    } else {
      // A rival lifts that very card out of their row and it turns face up on its way over.
      const sv = this.table.seat(player);
      cm = this.takeFrom(player, card);
      cm.setVariant('pile');
      sv?.figure.setReach(0.75, 'R');
      audio.play('swish');
      await liftOut(cm.root, this.table.center, 0.16);
      await flyCurve(cm.root, show, 0.42, { lift: 0.2, roll: 0.3, trail: { fx: this.fx, color: '#ffd08a' } });
      sv?.figure.setReach(0, 'R');
    }
    this.showcaseLabel(name, target ? this.nameOf(target) : null);
    await this.fly(cm.root, show, 0.55);
    await flyCurve(cm.root, () => above, 0.2, { lift: 0.02, roll: 0 });
    await slam();
    this.table.pushPile(cm);
    this.pendingMesh = cm;
    this.impact(slot.p, player);
    if (this.isMe(player)) {
      if (effect === 'scry') this.myScried++;
      if (target) this.myMarked++;
    }
    const who = this.nameOf(player);
    if (card.type === 'glass') this.mirrorShimmer(slot.p, effect);
    this.tutorial('play', { player, card, target });
  }

  /** Where a played card floats for everyone to see: above the pile, toward the viewer. */
  private showcasePos(): THREE.Vector3 {
    const cam = this.app.gfx.camera.position;
    const pile = this.table.pilePos;
    return pile.clone().add(V(0, 0.36, 0)).lerp(cam, 0.12);
  }

  /** The played card's name (and its target) under the floating card, facing the viewer; fades after it lands. */
  private showcaseLabel(name: string, target: string | null): void {
    if (tweens.instant) return;
    const cam = this.app.gfx.camera;
    const t = makeText(target ? `${name}\n→ ${target}` : name, { size: 0.062, color: '#fff3d8', glow: 1.15, font: FONT3D.gothic, outline: 0.006, maxWidth: 1.2 });
    const up = V(0, 1, 0).applyQuaternion(cam.quaternion);
    t.position.copy(this.showcasePos()).addScaledVector(up, -(0.224 * 1.55) / 2 - 0.07);
    t.quaternion.copy(cam.quaternion);
    t.renderOrder = 40;
    t.scale.setScalar(0.6);
    this.fx.group.add(t);
    void tweens.to(0.25, (k) => t.scale.setScalar(0.6 + 0.4 * ease.outBack(k)));
    void tweens.to(0.5, (k) => ((t.fillOpacity = 1 - k), (t.outlineOpacity = 0.6 * (1 - k))), { delay: 1.6 }).then(() => {
      this.fx.group.remove(t);
      t.dispose();
    });
  }

  /** Card impact on the pile (cosmetic: varies with the player's equipped impact). */
  private impact(at: THREE.Vector3, player: PlayerId): void {
    const look = this.seats.find((s) => s.id === player)?.look?.impact ?? 'dust';
    const p = at.clone().add(V(0, 0.01, 0));
    switch (look) {
      case 'embers':
        this.fx.burst({ at: p, count: 22, color: '#ff8a3a', intensity: 3, speed: 0.6, up: 1.2, life: 0.9, size: 0.02, gravity: 0.3 });
        break;
      case 'gold':
        this.fx.burst({ at: p, count: 18, color: '#ffd76a', intensity: 3, speed: 0.7, up: 1.4, life: 0.8, size: 0.022, gravity: -1.6 });
        audio.play('coins', { vol: 0.35 });
        break;
      case 'frost':
        this.fx.burst({ at: p, count: 24, color: '#bfe6ff', intensity: 2.6, speed: 0.5, up: 0.5, life: 1.1, size: 0.02, gravity: -0.2 });
        break;
      case 'ravens':
        this.fx.burst({ at: p, count: 10, color: '#202020', intensity: 1, speed: 0.6, up: 1.6, life: 1.4, size: 0.04, gravity: 0.4, kind: 'feather' });
        break;
      case 'holy':
        this.fx.burst({ at: p, count: 16, color: '#fff2c0', intensity: 3.5, speed: 0.4, up: 2, life: 1.2, size: 0.03, gravity: 0.5 });
        break;
      case 'smoke':
        this.fx.burst({ at: p, count: 14, color: '#8a7a6a', intensity: 0.6, speed: 0.25, up: 1, life: 1.6, size: 0.06, gravity: 0.15 });
        break;
      default:
        this.fx.burst({ at: p, count: 8, color: '#ffd9a0', intensity: 1.2, speed: 0.25, up: 0.6, life: 0.5, size: 0.02, gravity: -0.2 });
    }
  }

  private mirrorShimmer(at: THREE.Vector3, effect: CardType): void {
    const ghost = this.newCard({ id: -1, type: effect }, { p: at.clone().add(V(0, 0.04, 0)), q: Q_FACE_PLAYER.clone(), s: 1.1 });
    ghost.tint(0.8, 0.95, 1.1, 0.4);
    const fl = this.fx.flash(at.clone().add(V(0, 0.12, 0)), new THREE.Color(1.4, 2.2, 3), 0.6);
    void tweens.to(1.1, (k) => {
      ghost.root.position.y = at.y + 0.04 + k * 0.22;
      ghost.root.scale.setScalar(1.1 + k * 0.2);
      (fl.material as THREE.SpriteMaterial).opacity = Math.sin(k * Math.PI);
      ghost.root.visible = k < 0.95;
    }).then(() => {
      ghost.dispose();
      this.fx.group.remove(fl);
    });
  }

  private onWindow(ms: number): void {
    this.phase = 'reaction';
    this.windowLen = ms;
    this.windowEnd = performance.now() + ms;
    this.refreshAffordances();
    this.tutorial('window');
    const p = this.pending;
    if (!this.tut && p && !p.cancelled && p.target === this.me && !this.isFriend(p.player) && HOSTILE.includes(p.effect)) {
      const answers = ['parry', 'breath', 'misdirect'].filter((t) => this.hand.ofType(t) && !this.locked(t as CardType));
      if (answers.length) this.hint(`${CARD_DEFS[p.effect].name} on you! Answer it?`, Math.min(ms, 2400));
    }
  }

  private async onParry(player: PlayerId, card: Card, cancelled: boolean, burned: boolean): Promise<void> {
    if (this.pending) {
      this.pending.cancelled = cancelled;
      this.pending.burned = this.pending.burned || burned;
    }
    const slot = this.table.pileSlot();
    const cm = this.takeFrom(player, card);
    cm.setVariant('table');
    audio.play('swish', { vol: 1.2 });
    await this.fly(cm.root, () => ({ p: slot.p, q: slot.q, s: slot.s }), 0.42, { arc: 0.22, spin: -1.2, ease: ease.inQuad });
    const at = slot.p.clone().add(V(0, 0.03, 0));
    if (card.type === 'breath') {
      audio.play('ignite', { vol: 1.4 });
      audio.play('whoosh');
      this.fx.burst({ at, count: 34, color: '#ff6a1a', intensity: 4, speed: 0.9, up: 1.4, life: 0.8, size: 0.035, gravity: 0.6 });
      const fl = this.fx.flash(at.clone().add(V(0, 0.08, 0)), new THREE.Color(4, 1.4, 0.3), 0.8);
      void tweens.to(0.6, (k) => ((fl.material as THREE.SpriteMaterial).opacity = Math.sin(k * Math.PI))).then(() => this.fx.group.remove(fl));
    } else {
      audio.play('parry');
      this.fx.burst({ at, count: 26, color: '#bfe0ff', intensity: 4, speed: 1.4, up: 0.8, life: 0.45, size: 0.025, gravity: -2.5 });
      const fl = this.fx.flash(at.clone().add(V(0, 0.02, 0)), new THREE.Color(2.5, 3, 4), 0.6);
      void tweens.to(0.4, (k) => ((fl.material as THREE.SpriteMaterial).opacity = Math.sin(k * Math.PI))).then(() => this.fx.group.remove(fl));
    }
    this.app.rig.shake(0.025);
    this.table.pushPile(cm);
    this.pendingMesh?.tint(cancelled ? 0.45 : 1, cancelled ? (burned ? 0.3 : 0.45) : 1, cancelled ? (burned ? 0.25 : 0.5) : 1);
    if (!this.isMe(player)) this.showPreview(card, 900);
    this.tutorial('parry', { player, cancelled });
    await tweens.wait(0.3);
  }

  private async onRedirect(player: PlayerId, card: Card, target: PlayerId): Promise<void> {
    if (this.pending) this.pending.target = target;
    const slot = this.table.pileSlot();
    const cm = this.takeFrom(player, card);
    cm.setVariant('table');
    audio.play('whoosh');
    await this.fly(cm.root, () => ({ p: slot.p, q: slot.q, s: slot.s }), 0.22, { arc: 0.16, spin: 2.4 });
    this.table.pushPile(cm);
    // A streak of violet light from the pile to the new mark.
    const from = slot.p.clone().add(V(0, 0.05, 0));
    const to = this.seatHead(target);
    const orb = this.fx.flash(from, new THREE.Color(2.4, 0.8, 2.6), 0.25);
    await tweens.to(0.26, (k) => {
      orb.position.lerpVectors(from, to, k);
      orb.position.y += Math.sin(k * Math.PI) * 0.3;
      (orb.material as THREE.SpriteMaterial).opacity = 1;
      if (Math.random() < 0.5) this.fx.burst({ at: orb.position.clone(), count: 2, color: '#d070ff', intensity: 2.5, speed: 0.05, life: 0.4, size: 0.02, gravity: 0 });
    }, { ease: ease.inOutQuad });
    this.fx.group.remove(orb);
    this.fx.burst({ at: to, count: 20, color: '#d070ff', intensity: 3, speed: 0.6, life: 0.6, size: 0.025, gravity: 0 });
    this.app.rig.shake(0.015);
    if (this.isMe(target)) this.hint('It is aimed at you now!', 1600);
  }

  private async onPrivateer(player: PlayerId, card: Card): Promise<void> {
    const cm = this.takeFrom(player, card);
    cm.setVariant('table');
    const spot = this.table.pilePos.clone().add(V(-0.05, 0.16, 0.22 + this.claims.length * 0.05));
    audio.play('swish');
    await this.fly(cm.root, () => ({ p: spot, q: Q_FACE_PLAYER.clone(), s: 0.85 }), 0.45, { arc: 0.12 });
    audio.play('coins', { vol: 0.4 });
    this.claims.push({ player, mesh: cm });
  }

  private async onResolve(player: PlayerId, card: Card, effect: CardType, cancelled: boolean, dur: number): Promise<void> {
    this.table.setRing(0, 0);
    this.windowEnd = 0;
    this.phase = 'turn';
    if (cancelled) {
      audio.play('snuff', { vol: 0.8 });
    } else if (effect === 'slip') {
      audio.play('whoosh');
    }
    this.tutorial('resolve', { player, card, cancelled });
    this.pending = null;
    await tweens.wait(dur);
  }

  private async onBurn(card: Card): Promise<void> {
    const cm = this.table.takeFromPile(card.id) ?? this.pendingMesh;
    if (!cm) return;
    audio.play('ignite', { vol: 1.2 });
    const start = cm.root.position.clone();
    const q0 = cm.root.quaternion.clone();
    const spin = new THREE.Quaternion();
    // It catches where it lies: rises in flame, chars from the edges and curls.
    await tweens.to(0.72, (k) => {
      cm.root.position.copy(start).add(V(0, ease.outCubic(k) * 0.24, 0));
      cm.root.quaternion.copy(q0).premultiply(spin.setFromAxisAngle(V(0, 1, 0), k * 1.2));
      cm.root.scale.set(1 - Math.sin(k * Math.PI * 3) * 0.06 * k, 1, 1 - k * 0.15);
      const c = 1 - k * 0.8;
      cm.tint(c, c * (0.75 - k * 0.4), c * (0.6 - k * 0.45), k * 0.6);
      if (Math.random() < 0.8) {
        this.fx.burst({ at: cm.root.position.clone(), count: 6, color: Math.random() < 0.5 ? '#ff5a1a' : '#ffc24a', intensity: 3.8, speed: 0.3, up: 1.6, life: 0.6, size: 0.05, gravity: 0.6, spread: V(0.16, 0.02, 0.12) });
      }
    }, { ease: ease.linear });
    // Collapses into a fireball…
    const ball = this.fx.flash(cm.root.position.clone(), new THREE.Color(3, 1.4, 0.4), 0.05);
    (ball.material as THREE.SpriteMaterial).opacity = 1;
    await tweens.to(0.22, (k) => {
      cm.root.scale.setScalar(Math.max(0.01, 1 - k));
      ball.scale.setScalar(0.05 + k * 0.22);
    }, { ease: ease.inCubic });
    this.fx.burst({ at: cm.root.position.clone(), count: 22, color: '#ff7a2a', intensity: 3, speed: 0.6, up: 0.6, life: 0.7, size: 0.025, gravity: -0.4 });
    cm.root.visible = false;
    this.fx.group.remove(ball);
    // …that streaks into the deck, which flares as it swallows it.
    await streak(this.fx, this.app.tavern.glowTex, this.fx.group, cm.root.position.clone(), this.table.deckTopWorld(), new THREE.Color('#ff7a2a'), 0.32, 0.12);
    audio.play('place');
    this.app.rig.shake(0.008);
    const flare = this.fx.flash(this.table.deckTopWorld(), new THREE.Color(3, 1.3, 0.4), 0.3);
    void tweens.to(0.5, (k) => ((flare.material as THREE.SpriteMaterial).opacity = 1 - k)).then(() => this.fx.group.remove(flare));
    cm.dispose();
    this.pendingMesh = null;
  }

  private async onCopy(player: PlayerId, card: Card): Promise<void> {
    const claim = this.claims.find((c) => c.player === player);
    if (claim) {
      claim.mesh.setCard({ id: -2, type: 'privateer' });
      const pt = this.table.pileSlot();
      void this.fly(claim.mesh.root, () => ({ p: pt.p, q: pt.q, s: pt.s }), 0.35).then(() => this.table.pushPile(claim.mesh));
    }
    const at = { p: this.table.pilePos.clone().add(V(0, 0.08, 0)), q: Q_FACE_PLAYER.clone(), s: 1 };
    const cm = this.newCard(card, at, this.isMe(player) ? 'hand' : 'table');
    cm.tint(0.8, 0.95, 1.1);
    if (this.isMe(player)) {
      await this.fly(cm.root, () => this.camX(0, 0.02, 0.5, 1.05), 0.5, { arc: 0.12 });
      cm.tint(1, 1, 1);
      await tweens.wait(0.2);
      this.addToHand(cm);
    } else await this.giveToSeat(player, cm, 0.6);
  }

  private async onPass(from: PlayerId, to: PlayerId, card: Card): Promise<void> {
    const claim = this.claims.find((c) => c.player === from);
    const cm = claim?.mesh ?? this.newCard(card, { p: this.table.pilePos.clone().add(V(0, 0.1, 0)), q: Q_FACE_PLAYER.clone(), s: 1 });
    if (this.isMe(to)) {
      cm.setVariant('hand');
      await this.fly(cm.root, () => this.camX(0, 0.02, 0.5, 1.05), 0.5, { arc: 0.12 });
      await tweens.wait(0.15);
      this.addToHand(cm);
    } else await this.giveToSeat(to, cm, 0.6);
  }

  private async onScry(player: PlayerId, cards: Card[] | undefined, ms: number, count?: number): Promise<void> {
    this.phase = 'scry';
    const from = this.deckX();
    this.scryMeshes = [];
    const visible = !!cards;
    // Only as many as the deck still holds (one or two near the end), for the player and the onlookers alike.
    const n = visible ? cards!.length : (count ?? 3);
    const mid = (n - 1) / 2;
    for (let i = 0; i < n; i++) this.scryMeshes.push(this.newCard(visible ? cards![i] : null, from, visible ? 'hand' : 'table'));
    // A violet glow wells up from the deck and the top cards peel off one after another.
    const fl = this.fx.flash(this.table.deckTopWorld(), new THREE.Color(1.8, 0.8, 3), 0.6);
    void tweens.to(0.9, (k) => ((fl.material as THREE.SpriteMaterial).opacity = Math.sin(k * Math.PI) * 0.8)).then(() => this.fx.group.remove(fl));
    this.fx.burst({ at: this.table.deckTopWorld(), count: 26, color: '#b37aff', intensity: 3, speed: 0.25, up: 2.2, life: 1.1, size: 0.025, gravity: 0.3, spread: V(0.2, 0.02, 0.15) });
    const rise = (cm: CardMesh, i: number, to: () => XForm) =>
      tweens.wait(i * 0.12).then(() => this.peel(cm, this.app.gfx.camera.position, 0.14)).then(() => flyCurve(cm.root, to, 0.5, { lift: 0.16, trail: { fx: this.fx, color: '#c79aff', every: 0.08 } }));
    if (visible) {
      const jobs = this.scryMeshes.map((cm, i) => rise(cm, i, () => this.camX((i - mid) * 0.165, 0.05 - Math.abs(i - mid) * 0.012, 0.62 + Math.abs(i - mid) * 0.02, 1.05)));
      await Promise.all(jobs);
      this.hand.lowered = 0.6;
      this.scryMeshes.forEach((cm) => {
        if (!cm.card) return;
        const card = cm.card;
        this.staticPicks.push(this.nav.picker.add({ object: cm.face, priority: -2, onHover: (on) => (on ? this.showPreview(card) : this.hidePreview()) }));
      });
      const mine = this.isMe(player);
      if (this.tut) this.hint('Only you can see the future. The Hooded Hand lurks just beneath the top card.');
      if (mine) {
        this.action('Done', () => {
          this.action(null);
          void this.t.send({ t: 'scryDone' });
        });
      }
    } else {
      const sv = this.table.seat(player);
      const jobs = this.scryMeshes.map((cm, i) => {
        const p = this.table.deckPos.clone().add(V(0.05, 0.24, (i - mid) * 0.13));
        const dummy = new THREE.Object3D();
        dummy.position.copy(p);
        dummy.lookAt(sv ? sv.figure.root.position.clone().add(V(0, 0.5, 0)) : p.clone().add(V(1, 0, 0)));
        return rise(cm, i, () => ({ p, q: dummy.quaternion.clone(), s: 0.95 }));
      });
      await Promise.all(jobs);
    }
  }

  private async onScryEnd(): Promise<void> {
    this.action(null);
    this.hand.lowered = 0;
    if (!this.tut) this.hint(null);
    // They fold back onto the deck in reverse order, top card last.
    const n = this.scryMeshes.length;
    await Promise.all(
      this.scryMeshes.map((cm, i) =>
        tweens
          .wait((n - 1 - i) * 0.09)
          .then(() => flyCurve(cm.root, () => this.deckX(), 0.36, { lift: 0.1, trail: { fx: this.fx, color: '#c79aff', every: 0.1 } }))
          .then(() => audio.play('place', { vol: 0.35 }))
      )
    );
    for (const cm of this.scryMeshes) cm.dispose();
    this.scryMeshes = [];
    this.hidePreview();
    this.phase = 'turn';
    this.tutorial('scryEnd');
  }

  private async onShuffle(by: PlayerId): Promise<void> {
    audio.play('shuffle');
    const sv = this.table.seat(by);
    sv?.figure.setReach(0.7, 'L');
    sv?.figure.setReach(0.7, 'R');
    const center = this.table.deckTopWorld();
    const qDeck = this.table.deckQuat();
    // The deck's long side, so the halves split sideways as hands would hold them.
    const side = new THREE.Vector3(0, 0, 1).applyQuaternion(this.table.deckQuat().multiply(Q_FLAT_DOWN.clone().invert()));
    const half = 9;
    const packs: CardMesh[][] = [[], []];
    for (let i = 0; i < half; i++) for (const pk of packs) pk.push(this.newCard(null, this.deckX()));
    const bend = new THREE.Quaternion();
    const lean = new THREE.Quaternion();
    const tAxis = new THREE.Vector3(1, 0, 0);
    // Split into two packets that tilt up at their inner edges, riffle down card by card from alternate sides,
    // bow into a bridge, and square up with a tap.
    await tweens.to(1.2, (k) => {
      const split = k < 0.2 ? ease.outCubic(k / 0.2) : k < 0.72 ? 1 : 1 - ease.inOutCubic((k - 0.72) / 0.18);
      // The whole riffle happens up in the air, in front of everyone, then comes down onto the deck.
      const air = 0.13 * (k < 0.16 ? ease.outCubic(k / 0.16) : k > 0.84 ? 1 - ease.inCubic((k - 0.84) / 0.16) : 1);
      packs.forEach((pk, s) => {
        const dirS = s === 0 ? -1 : 1;
        pk.forEach((g, i) => {
          // Each card falls from its packet onto the growing stack in the middle (interleaved).
          const order = i * 2 + s;
          const fall = clamp((k - 0.22 - order * 0.022) / 0.08, 0, 1);
          const stackY = order * 0.0045;
          const packY = i * 0.0045;
          const x = dirS * 0.2 * split * (1 - fall);
          const y = (1 - fall) * (packY + 0.03 * split) + fall * stackY + Math.sin(fall * Math.PI) * 0.03;
          // Bridge: the finished stack bows up in the middle, then lies flat.
          const bridge = k > 0.62 && k < 0.92 ? Math.sin(((k - 0.62) / 0.3) * Math.PI) : 0;
          g.root.position.copy(center).addScaledVector(side, x).add(V(0, air + y + bridge * 0.03 * Math.sin((order / (half * 2)) * Math.PI), 0));
          g.root.quaternion.copy(qDeck).multiply(lean.setFromAxisAngle(tAxis, dirS * 0.35 * split * (1 - fall))).multiply(bend.setFromAxisAngle(tAxis, bridge * 0.1 * (order / (half * 2) - 0.5)));
        });
      });
      if (k > 0.9 && k < 0.92) {
        audio.play('place', { vol: 0.5 });
        this.fx.burst({ at: center.clone(), count: 10, color: '#ffe0a0', intensity: 2, speed: 0.25, up: 0.3, life: 0.5, size: 0.015, gravity: 0.2, spread: V(0.2, 0.01, 0.12) });
      }
    }, { ease: ease.linear });
    packs.flat().forEach((g) => g.dispose());
    sv?.figure.setReach(0, 'L');
    sv?.figure.setReach(0, 'R');
  }

  private async onReveal(card: Card): Promise<void> {
    const cm = this.newCard(card, { p: this.table.deckTopWorld(), q: Q_FLAT_DOWN.clone(), s: 1 }, 'hand');
    audio.play('flip');
    await this.fly(cm.root, () => this.camX(0, 0.08, 0.7, 1.1), 0.5, { arc: 0.15, ease: ease.outCubic });
    this.showPreview(card, 1200);
    if (card.type === 'hand') {
      audio.play('heartbeat');
      this.app.rig.shake(0.02);
      this.hint('Everyone sees it: the Hooded Hand sits on top!', 2000);
    } else this.hint(`The top card is ${CARD_DEFS[card.type].name}.`, 1800);
    await tweens.wait(1.0);
    await this.fly(cm.root, () => this.deckX(), 0.5, { arc: 0.1 });
    audio.play('place', { vol: 0.5 });
    cm.dispose();
    this.hidePreview();
  }

  private onGivePrompt(from: PlayerId, to: PlayerId, ms: number): void {
    this.phase = 'give';
    this.give = { from, to };
    this.giveEnd = performance.now() + ms;
    if (this.isMe(from)) {
      this.hint(`${this.nameOf(to)} demands a card. Click the one you'll hand over.`);
      this.app.rig.shake(0.01);
    } else if (this.isMe(to)) this.hint(`${this.nameOf(from)} is choosing what to give you…`);
    this.refreshAffordances();
  }

  private async onSteal(from: PlayerId, to: PlayerId, card?: Card): Promise<void> {
    // The card changing hands ends a Pickpocket's give: the turn carries on (the engine sends no new turn event, so
    // without this the screen stayed in 'give' and refused every play and draw until the turn timer ran out).
    if (this.phase === 'give') this.phase = 'turn';
    this.give = null;
    this.giveEnd = 0;
    this.hint(null);
    if (!card && !this.table.seat(from) && !this.isMe(from)) return;
    if (!card && (this.isMe(from) || this.isMe(to))) {
      if (from === to) return;
    }
    const cm = this.takeFrom(from, card ?? null);
    audio.play('swish');
    if (!this.isMe(from)) await liftOut(cm.root, this.isMe(to) ? this.app.gfx.camera.position : this.table.seat(to)!.pos, 0.16);
    if (this.isMe(to)) {
      cm.setVariant('hand');
      await this.fly(cm.root, () => this.camX(0, 0.02, 0.55, 1, true), 0.45, { arc: 0.1 });
      if (card) cm.setCard(card);
      await this.fly(cm.root, () => this.camX(0, 0.02, 0.55, 1.05), 0.3, { ease: ease.outCubic });
      audio.play('coins', { vol: 0.6 });
      await tweens.wait(0.2);
      this.addToHand(cm);
    } else {
      if (this.isMe(from)) this.hint(`${this.nameOf(to)} pockets your ${card ? CARD_DEFS[card.type].name : 'card'}.`, 1800);
      await this.giveToSeat(to, cm, 0.65, '#ffd76a');
    }
  }

  private async onOwed(player: PlayerId, by: PlayerId, turns: number): Promise<void> {
    const sv = this.table.seat(player);
    // A blazing bolt leaps from the Bounty on the pile to its mark…
    const from = (this.table.pileTop()?.root.position.clone() ?? this.table.pilePos.clone()).add(V(0, 0.05, 0));
    const at = this.isMe(player) ? this.camX(0, -0.06, 0.45).p : this.seatHead(player).add(V(0, -0.1, 0));
    audio.play('whoosh', { vol: 0.8 });
    await streak(this.fx, this.app.tavern.glowTex, this.fx.group, from, at, new THREE.Color('#ff4a1a'), 0.4, 0.26);
    // …and strikes: a red flash, a shower of embers, and a ring of fire on the table in front of them.
    audio.play('bounty');
    this.app.rig.shake(this.isMe(player) ? 0.05 : 0.035);
    const hit = this.fx.flash(at, new THREE.Color(3, 0.6, 0.3), 0.35);
    void tweens.to(0.45, (k) => ((hit.material as THREE.SpriteMaterial).opacity = 1 - k)).then(() => this.fx.group.remove(hit));
    this.fx.burst({ at, count: 30, color: '#ff5a1a', intensity: 3.2, speed: 0.7, up: 0.4, life: 0.8, size: 0.025, gravity: -0.8 });
    if (sv) {
      const ringAt = this.table.center.clone().addScaledVector(sv.out, 0.78).setY(this.app.tavern.tableTop + 0.01);
      const ring = this.fx.ring(ringAt, new THREE.Color(3, 0.7, 0.3), Q_FLAT_UP.clone());
      void tweens.to(0.9, (k) => {
        ring.scale.setScalar(0.08 + k * 0.22);
        (ring.material as THREE.Material).opacity = 1 - k;
      }).then(() => this.fx.group.remove(ring));
    } else {
      const g = this.app.gfx.grade.u('uDanger');
      void tweens.to(0.6, (k) => (g.value = Math.max(g.value, Math.sin(k * Math.PI) * 0.35)));
    }
    sv?.figure.setReach(0.1, 'L');
    sv?.figure.flinch();
    this.allLook(this.isMe(player) ? this.app.gfx.camera.position.clone() : this.seatHead(player), player);
    setTimeout(() => this.allLook(null), 1600);
    this.owed.set(player, turns);
    this.refreshTurns();
    this.tutorial('owed', { player });
    await tweens.wait(0.18);
    sv?.figure.setReach(0, 'L');
    void by;
  }

  private async onReverse(dir: 1 | -1, dur: number): Promise<void> {
    this.table.reverse(dir);
    audio.play('whoosh', { vol: 1.2 });
    audio.play('chime', { at: 0.2, vol: 0.5 });
    await tweens.wait(dur);
  }

  private async onLock(player: PlayerId, type: CardType, turns: number): Promise<void> {
    this.table.showChains(true);
    audio.play('parry', { vol: 0.8 });
    audio.play('thud', { at: 0.2, vol: 0.6 });
    this.app.rig.shake(0.02);
    await tweens.wait(1.2);
  }

  private async onUnlock(type: CardType): Promise<void> {
    this.table.showChains(false);
    audio.play('coins', { vol: 0.5 });
    await tweens.wait(0.5);
  }

  private async onWard(player: PlayerId, target: PlayerId): Promise<void> {
    audio.play('chime');
    audio.play('angel', { vol: 0.35 });
    const at = this.isMe(target) ? this.camX(0, -0.05, 0.6).p : this.seatHead(target);
    this.fx.burst({ at, count: 30, color: '#ffe08a', intensity: 3, speed: 0.6, life: 0.9, size: 0.025, gravity: 0 });
    this.table.setWard(target, true);
    await tweens.wait(1.1);
  }

  private async onWarded(target: PlayerId, card: Card): Promise<void> {
    audio.play('parry');
    const at = this.isMe(target) ? this.camX(0, -0.05, 0.6).p : this.seatHead(target);
    this.fx.burst({ at, count: 36, color: '#ffe08a', intensity: 4, speed: 1.2, life: 0.6, size: 0.03, gravity: -1 });
    this.table.setWard(target, false);
    this.pendingMesh?.tint(0.45, 0.45, 0.5);
    this.app.rig.shake(0.02);
    await tweens.wait(1.0);
  }

  private async onRetake(player: PlayerId, card: Card): Promise<void> {
    const cm = this.table.takeFromPile(card.id) ?? this.newCard(card, { p: this.table.pilePos.clone(), q: Q_FLAT_DOWN.clone(), s: 1 });
    audio.play('swish');
    if (this.isMe(player)) {
      cm.setCard(card);
      cm.setVariant('hand');
      await this.fly(cm.root, () => this.camX(0, 0.02, 0.5, 1.05), 0.55, { arc: 0.15 });
      await tweens.wait(0.2);
      this.addToHand(cm);
    } else await this.giveToSeat(player, cm, 0.7);
  }

  private async onSwap(a: PlayerId, b: PlayerId, handA?: Card[], handB?: Card[]): Promise<void> {
    audio.play('whoosh', { vol: 1.2 });
    audio.play('shuffle', { at: 0.2, vol: 0.6 });
    const meIn = this.isMe(a) || this.isMe(b);
    const other = this.isMe(a) ? b : a;
    const myNew = this.isMe(a) ? handA : handB;
    if (meIn) {
      // My cards fly to them; theirs fly to me.
      const mine = this.hand.cards.splice(0);
      mine.forEach((c) => {
        this.unregister(c);
        this.app.gfx.scene.attach(c.root);
        c.setVariant('table');
      });
      const sv = this.table.seat(other)!;
      const theirs = sv.hand.splice(0);
      theirs.forEach((c) => (c.face.visible = true));
      const n1 = mine.length;
      const jobs: Promise<void>[] = [];
      mine.forEach((c, i) => jobs.push(this.fly(c.root, () => this.table.handSlot(other, i, n1), 0.8, { arc: 0.3 }).then(() => c.setCard(null))));
      theirs.forEach((c, i) => jobs.push(this.fly(c.root, () => this.camX((i - theirs.length / 2) * 0.05, 0.02, 0.55, 1, true), 0.8, { arc: 0.3 })));
      await Promise.all(jobs);
      sv.hand.push(...mine);
      void this.table.layoutSeat(other, 0.2);
      theirs.forEach((c) => c.dispose());
      for (const card of myNew ?? []) this.addToHand(this.newCard(card, this.camX(0, 0.02, 0.55, 1), 'hand'));
    } else {
      const sa = this.table.seat(a)!;
      const sb = this.table.seat(b)!;
      const ha = sa.hand.splice(0);
      const hb = sb.hand.splice(0);
      [...ha, ...hb].forEach((c) => (c.face.visible = true));
      const jobs: Promise<void>[] = [];
      ha.forEach((c, i) => jobs.push(this.fly(c.root, () => this.table.handSlot(b, i, ha.length), 0.8, { arc: 0.3 })));
      hb.forEach((c, i) => jobs.push(this.fly(c.root, () => this.table.handSlot(a, i, hb.length), 0.8, { arc: 0.3 })));
      await Promise.all(jobs);
      sa.hand.push(...hb);
      sb.hand.push(...ha);
      if (sa.mate && handA) sa.hand.forEach((c, i) => c.setCard(handA[i] ?? null));
      if (sb.mate && handB) sb.hand.forEach((c, i) => c.setCard(handB[i] ?? null));
    }
    await tweens.wait(0.3);
  }

  private async onDraw(player: PlayerId, card: Card | undefined, bottom: boolean, dur: number): Promise<void> {
    const from = bottom ? { p: this.table.deckPos.clone().add(V(0, 0.002, 0)), q: this.table.deckQuat(), s: DECK_S } : this.deckX();
    const isHand = card?.type === 'hand';
    // A plain draw is near instant (the turn passes straight on); drawing the Hooded Hand keeps a short, tense pull.
    const quick = Math.max(0.06, dur * 0.9);
    if (this.isMe(player)) {
      const cm = this.newCard(card ?? null, from, 'hand');
      audio.play('draw');
      if (isHand) {
        await this.peel(cm, this.app.gfx.camera.position, 0.12);
        await flyCurve(cm.root, () => this.camX(0, 0.03, 0.52, 1.08, true), 0.28, { lift: 0.1, ease: ease.outCubic });
        this.hand.lowered = 0.25;
        await this.tremble(cm.root, 0.22);
        this.hand.lowered = 0;
        this.doomMesh = cm;
        return;
      }
      // Straight from the deck into your hand, turning over on the way.
      await this.fly(cm.root, () => this.camX(0, 0.02, 0.5, 1.1), quick, { ease: ease.outCubic });
      this.addToHand(cm);
      this.tutorial('drew');
    } else {
      const sv = this.table.seat(player)!;
      const cm = this.newCard(null, from);
      audio.play('draw', { vol: 0.7 });
      sv.figure.setReach(0.85, 'L');
      sv.figure.lean = 0.8;
      setTimeout(() => (sv.figure.lean = 0), 400);
      if (isHand) {
        await this.peel(cm, sv.pos, 0.12);
        const p = this.table.pilePos.clone().add(V(0.02, 0.2, 0));
        const dummy = new THREE.Object3D();
        dummy.position.copy(p);
        dummy.lookAt(sv.figure.root.position.clone().add(V(0, 0.5, 0)));
        await this.fly(cm.root, () => ({ p, q: dummy.quaternion.clone(), s: 1.25 }), 0.42, { arc: 0.1 });
        cm.setCard(card!);
        this.doomMesh = cm;
        sv.figure.setReach(0, 'L');
        return;
      }
      if (card && sv.mate) cm.setCard(card);
      // Into the row at a spot of their choosing; the others shuffle aside to make room.
      await this.giveToSeat(player, cm, quick);
      sv.figure.setReach(0, 'L');
    }
  }

  private async onDoom(player: PlayerId, card: Card, ms: number, hasAngel?: boolean): Promise<void> {
    this.phase = 'rescue';
    this.doomed = player;
    const app = this.app;
    const tv = app.tavern;
    audio.cutMusic();
    audio.play('stinger');
    this.hint(null);
    this.hidePreview();
    const cm = this.doomMesh ?? this.newCard(card, this.deckX());
    this.doomMesh = cm;
    cm.setCard(card);
    void tweens.to(0.7, (k) => {
      app.gfx.grade.u('uDanger').value = k;
      tv.setLightLevel(1 - k * 0.45);
      app.gfx.chroma.offset.set(0.0012 * k, 0.0008 * k);
    });
    tv.flames.uniforms.uTint.value.setRGB(1.4, 0.55, 0.45);
    this.allLook(this.isMe(player) ? this.app.gfx.camera.position.clone() : this.seatHead(player), player, 0.6);
    if (this.isMe(player)) {
      const q0 = cm.root.quaternion.clone();
      await tweens.to(0.45, (k) => {
        const t = this.camX(0.0, 0.03, 0.5, 1.15);
        cm.root.position.copy(t.p);
        cm.root.quaternion.slerpQuaternions(q0, t.q, k);
      }, { ease: ease.outBack });
      app.rig.shake(0.03);
      this.fx.burst({ at: cm.root.position.clone(), count: 20, color: '#ff3a1a', intensity: 3, speed: 0.6, life: 0.7, size: 0.03, gravity: 0 });
      this.hand.lowered = 0.35;
    } else {
      const q0 = cm.root.quaternion.clone();
      const p = cm.root.position.clone();
      const dummy = new THREE.Object3D();
      dummy.position.copy(p);
      dummy.lookAt(app.gfx.camera.position);
      await tweens.to(0.45, (k) => cm.root.quaternion.slerpQuaternions(q0, dummy.quaternion, k), { ease: ease.outBack });
      app.rig.shake(0.02);
      const sv = this.table.seat(player);
      if (sv) sv.figure.breathe = 6;
    }
    for (const n of [3, 2, 1]) {
      this.countdownEl.textContent = String(n);
      this.countdownEl.style.opacity = '1';
      this.placeCountdown(0);
      audio.play('heartbeat');
      await tweens.to(0.85, (k) => (this.countdownEl.style.transform = `translate(-50%,-50%) scale(${1.25 - k * 0.25})`), { ease: ease.outCubic });
    }
    this.countdownEl.style.opacity = '0';
    this.rescueEnd = performance.now() + ms;
    if (this.isMe(player)) {
      void this.fly(cm.root, () => this.camX(0.12, 0.05, 0.6, 1.05), 0.4, { ease: ease.outCubic });
      this.hand.lowered = 0;
      const shackled = this.sync?.lock?.type === 'angel';
      if (hasAngel) this.hint(this.tut ? 'Quick! Click your Guardian Angel!' : this.sync?.last === 'angel' && !this.hand.ofType('angel') ? 'Your Looking Glass can copy the Angel. Play it!' : 'Play your Guardian Angel!');
      else this.hint(shackled ? 'Your Angels are in chains…' : 'No angel watches over you…');
    }
    this.refreshAffordances();
    this.tutorial('doom', { player });
  }

  private async onRescue(player: PlayerId, card: Card): Promise<void> {
    this.rescueEnd = 0;
    this.hint(null);
    const app = this.app;
    const tv = app.tavern;
    const doom = this.doomMesh!;
    let angel: CardMesh;
    if (this.isMe(player)) {
      angel = this.takeFrom(player, card);
      angel.setVariant('hand');
      await this.fly(angel.root, () => this.camX(-0.1, 0.06, 0.52, 1.15), 0.45, { arc: 0.06, ease: ease.outCubic });
    } else {
      angel = this.takeFrom(player, card);
      const p = doom.root.position.clone().add(V(-0.08, 0.06, -0.1));
      await this.fly(angel.root, () => ({ p, q: doom.root.quaternion.clone(), s: 1.25 }), 0.45, { arc: 0.1 });
    }
    // Saved: a happy chime, the red drains away and the candles come back.
    audio.play('blessing');
    this.allLook(null, undefined, -0.5);
    setTimeout(() => this.allLook(null, undefined, 0), 1500);
    tv.flames.uniforms.uTint.value.setRGB(1, 1, 1);
    await tweens.to(1.0, (k) => {
      app.gfx.grade.u('uDanger').value = 1 - k * 0.7;
      tv.setLightLevel(0.55 + k * 0.35);
    }, { ease: ease.outCubic });
    const sv = this.table.seat(player);
    if (sv) sv.figure.breathe = 1;
    const slot = this.table.pileSlot();
    angel.setVariant('table');
    await this.fly(angel.root, () => ({ p: slot.p, q: slot.q, s: slot.s }), 0.45, { arc: 0.1 });
    audio.play('place');
    this.table.pushPile(angel);
    this.tutorial('rescued', { player });
  }

  private onHidePrompt(player: PlayerId, ms: number): void {
    this.phase = 'hide';
    const doom = this.doomMesh!;
    if (this.isMe(player)) {
      void this.fly(doom.root, () => this.camX(0.13, 0.04, 0.62, 1.0), 0.35);
      this.openHideUi(ms);
    } else {
      const sv = this.table.seat(player);
      const p = this.table.deckPos.clone().add(V(0.02, 0.24, 0));
      const dummy = new THREE.Object3D();
      dummy.position.copy(p);
      dummy.lookAt(sv ? sv.figure.root.position.clone().add(V(0, 0.5, 0)) : p);
      void this.fly(doom.root, () => ({ p, q: dummy.quaternion.clone(), s: 1.1 }), 0.4, { arc: 0.05 });
    }
    this.tutorial('hidePrompt', { player });
  }

  private openHideUi(ms: number): void {
    const deck = this.sync?.deck ?? 0;
    let pos = 0;
    const track = h('div', { class: 'track' });
    const knob = h('div', { class: 'knob' }, h('span', { class: 'num' }, '1'), h('span', { class: 'tri' }));
    track.append(knob);
    const setPos = (p: number) => {
      pos = clamp(Math.round(p), 0, deck);
      knob.style.top = `${(deck > 0 ? pos / deck : 0) * 100}%`;
      (knob.querySelector('.num') as HTMLElement).textContent = String(pos + 1);
    };
    const fromEvent = (e: PointerEvent) => {
      const r = track.getBoundingClientRect();
      setPos(((e.clientY - r.top) / r.height) * deck);
    };
    let drag = false;
    track.addEventListener('pointerdown', (e) => {
      drag = true;
      track.setPointerCapture(e.pointerId);
      fromEvent(e);
      audio.play('tick');
    });
    track.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const before = pos;
      fromEvent(e);
      if (pos !== before) audio.play('tick');
    });
    track.addEventListener('pointerup', () => (drag = false));
    track.addEventListener('wheel', (e) => {
      setPos(pos + Math.sign(e.deltaY));
      audio.play('tick');
    });
    const confirm = h('button', { class: 'action-btn confirm' }, 'Confirm');
    confirm.addEventListener('click', () => {
      audio.play('click');
      this.closeHideUi();
      void this.t.send({ t: 'hide', position: pos });
    });
    const timer = h('div', { class: 'hide-timer' });
    const t0 = performance.now();
    const tick = () => {
      if (!this.hideUi) return;
      const left = Math.max(0, Math.ceil((ms - (performance.now() - t0)) / 1000));
      timer.textContent = left <= 30 ? `${left}s` : '';
      requestAnimationFrame(tick);
    };
    const labels = h('div', { class: 'labels' }, h('span', {}, 'Top of deck'), h('span', {}, deck > 2 ? 'Middle' : ''), h('span', {}, 'Bottom'));
    this.hideUi = h('div', { class: 'hide-ui' }, h('h3', {}, 'Hide the Hooded Hand!'), labels, track, confirm, timer);
    this.ui.append(this.hideUi);
    tick();
    setPos(0);
    this.hint(this.tut ? 'No one will know where you hide the Hooded Hand. Put it on top.' : 'No one will know where you hide it.');
    this.hintEl.classList.add('below');
    this.hidePreview();
    // Nothing to play while hiding: put the hand away so it does not cover the Hand.
    this.hand.hovered = null;
    this.hand.lowered = 1;
    // The pointer lives on the slider at the far left; keep the view steady instead of swinging after it.
    this.app.rig.lookScale = 0.25;
  }

  private closeHideUi(): void {
    this.hideUi?.remove();
    this.hideUi = null;
    this.hintEl.classList.remove('below');
    this.hand.lowered = 0;
    this.app.rig.lookScale = 1;
  }

  private async onHidden(player: PlayerId, position?: number): Promise<void> {
    this.closeHideUi();
    this.hint(null);
    const app = this.app;
    const tv = app.tavern;
    const doom = this.doomMesh;
    this.doomMesh = null;
    this.doomed = null;
    if (doom) {
      const deck = this.sync?.deck ?? 1;
      const depth = position != null ? position : Math.floor(deck / 2);
      const top = this.table.deckTopWorld();
      const into = this.table.deckPos.clone().add(V(-0.06, Math.max(0.002, (deck - depth) * 0.0011), 0));
      doom.setVariant('table');
      await this.fly(doom.root, () => ({ p: top.clone().add(V(-0.18, 0.06, 0)), q: Q_FLAT_DOWN.clone(), s: 1 }), 0.5, { arc: 0.12 });
      audio.play('swish');
      await this.fly(doom.root, () => ({ p: into, q: this.table.deckQuat(), s: DECK_S }), 0.35, { ease: ease.inQuad });
      audio.play('place');
      doom.dispose();
    }
    void tweens.to(0.8, (k) => {
      app.gfx.grade.u('uDanger').value = Math.min(app.gfx.grade.u('uDanger').value, 0.3 * (1 - k));
      app.gfx.chroma.offset.set(0, 0);
      tv.setLightLevel(0.9 + k * 0.1);
    });
    tv.flames.uniforms.uTint.value.setRGB(1, 1, 1);
    this.allLook(null);
    audio.startMusic();
    this.phase = 'turn';
    this.tutorial('hidden', { player });
    await tweens.wait(0.4);
  }

  /** Slain: a gunshot. A rival drops sideways out of the chair with blood at the side of the head; you fall. */
  private async onSlain(player: PlayerId): Promise<void> {
    this.clearAway(player);
    this.rescueEnd = 0;
    this.hint(null);
    this.hand.highlight.clear();
    const app = this.app;
    const tv = app.tavern;
    const mine = this.isMe(player);
    if (mine) this.iAmDead = true;
    else if (!this.iAmDead) this.outlasted++;
    this.renderRack();
    const sv = this.table.seat(player);
    await tweens.wait(0.35);
    audio.play('gunshot');
    app.rig.shake(mine ? 0.1 : 0.04);
    // The Hooded Hand that came for them goes down on the pile (where the engine discards it) instead of being left
    // hanging over the table.
    const doom = this.doomed === player ? this.doomMesh : null;
    if (doom) {
      this.doomMesh = null;
      this.doomed = null;
      doom.setVariant('pile');
      const slot = this.table.pileSlot();
      void this.fly(doom.root, () => slot, 0.4, { arc: 0.08, ease: ease.inQuad }).then(() => {
        audio.play('place');
        this.table.pushPile(doom);
      });
    }
    if (mine) {
      // Your hand drops, the room tips over as you fall, and it all goes dark.
      const myCards = this.hand.cards.splice(0);
      setTimeout(() => myCards.forEach((c) => void tweens.to(0.4, (k) => c.root.scale.setScalar(Math.max(0.001, 1 - k)), { ease: ease.inCubic }).then(() => c.dispose())), 1600);
      myCards.forEach((c) => {
        this.unregister(c);
        this.app.gfx.scene.attach(c.root);
        c.setVariant('table');
        const p = this.table.center.clone().add(V(-0.6 + Math.random() * 0.3, 0.003, (Math.random() - 0.5) * 0.8));
        const q = Q_FLAT_UP.clone().multiply(new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), Math.random() * 6));
        void this.fly(c.root, () => ({ p, q, s: 1 }), 0.5 + Math.random() * 0.3, { arc: 0.2 });
      });
      app.gfx.grade.u('uDanger').value = 1;
      this.table.meGone = true;
      audio.play('whoosh', { vol: 1.2 });
      await tweens.to(0.75, (k) => {
        // Back and up out of the chair, then down: the view swings up to the rafters and over.
        const up = Math.sin(k * Math.PI) * 1.5 - k * k * 1.25;
        app.rig.offset.set(-2.4 * k, up, 0.6 * k);
        app.rig.targetOffset.set(-2.4 * k - 3.2 * Math.sin(k * Math.PI), up + 3.4 * Math.sin(k * Math.PI * 0.9) - 1.2 * k, 1.6 * k);
      }, { ease: ease.linear });
      audio.play('thud', { vol: 1.5 });
      app.rig.shake(0.12);
      await tweens.to(0.9, (k) => (app.gfx.grade.u('uFade').value = k * 0.95));
      await tweens.wait(0.4);
    } else if (sv) {
      const f = sv.figure;
      // Shot from one side, thrown to the other.
      const dirSign = Math.random() < 0.5 ? -1 : 1;
      const side = new THREE.Vector3(-sv.out.z, 0, sv.out.x).multiplyScalar(dirSign);
      const head = this.seatHead(player);
      // The shot: a flash at the head and a heavy spray out of the far side.
      const flash = this.fx.flash(head.clone().addScaledVector(side, -0.1), new THREE.Color(4, 2.6, 1.4), 0.32);
      void tweens.to(0.14, (k) => ((flash.material as THREE.SpriteMaterial).opacity = 1 - k)).then(() => this.fx.group.remove(flash));
      this.fx.burst({ at: head.clone().addScaledVector(side, 0.13), dir: side, count: 48, color: '#7a0606', kind: 'blood', speed: 2.4, up: 0.25, life: 1.0, size: 0.026, gravity: -5, drag: 0.5 });
      this.fx.burst({ at: head.clone().addScaledVector(side, 0.1), dir: side.clone().add(V(0, -0.6, 0)), count: 18, color: '#4a0404', kind: 'blood', speed: 0.9, life: 1.3, size: 0.02, gravity: -6, drag: 0.4 });
      f.addBloodMark(dirSign);
      f.eyesOn = 0;
      app.rig.shake(0.07);
      const dropped = sv.hand.splice(0);
      dropped.forEach((c, i) => {
        c.setCard(null);
        c.face.visible = true;
        const p = sv.pos.clone().addScaledVector(sv.out, 0.1).addScaledVector(side, 0.3 + Math.random() * 0.4).add(V(0, 0.004 + i * 0.0015, 0));
        const q = Q_FLAT_DOWN.clone().multiply(new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), Math.random() * 6));
        void this.fly(c.root, () => ({ p, q, s: 1 }), 0.3 + Math.random() * 0.2, { arc: 0.16 });
      });
      // Blown clean out of the chair: a jolt, then the body is thrown across the room in a tumbling arc, crashes down
      // on the stage, while the chair goes over backwards.
      const r0 = f.root.position.clone();
      const q0 = f.root.quaternion.clone();
      const turn = new THREE.Quaternion();
      // Thrown over the table and across the room onto the far side of the stage, so the whole flight crosses your view.
      const S = STAGE;
      const r0z = f.root.position.z;
      const across = (r0z < S.ZC ? 1 : -1) * (1.5 + Math.random() * 0.6);
      const end = V(S.PX + 1.2 + Math.random() * 0.9, S.SF + 0.3, Math.max(S.Z0 + 0.4, Math.min(S.Z1 - 0.4, S.ZC + across)));
      const away = end.clone().sub(f.root.position).setY(0).normalize();
      const axis = new THREE.Vector3(0, 1, 0).cross(away).normalize();
      await tweens.to(0.07, (k) => {
        f.root.position.copy(r0).addScaledVector(away, 0.12 * k).add(V(0, 0.06 * k, 0));
        f.root.quaternion.copy(q0).premultiply(turn.setFromAxisAngle(axis, 0.4 * k));
      }, { ease: ease.outQuad });
      const r1 = f.root.position.clone();
      const c0 = sv.chair.quaternion.clone();
      const cp0 = sv.chair.position.clone();
      void tweens.to(0.45, (k) => {
        sv.chair.quaternion.copy(c0).premultiply(turn.setFromAxisAngle(axis, 1.35 * k));
        sv.chair.position.copy(cp0).addScaledVector(away, 0.35 * k);
      }, { ease: ease.outBack });
      audio.play('whoosh', { vol: 1.2 });
      let trail = 0;
      await tweens.to(1.15, (k) => {
        f.root.position.lerpVectors(r1, end, k);
        // High enough to clear the table and players, low enough to stay in your view.
        f.root.position.y += Math.sin(k * Math.PI) * 0.7;
        f.root.quaternion.copy(q0).premultiply(turn.setFromAxisAngle(axis, 0.4 + k * Math.PI * 4.6));
        if (k - trail > 0.06) {
          trail = k;
          this.fx.burst({ at: f.root.position.clone().add(V(0, 0.5, 0)), count: 4, color: '#6e0606', kind: 'blood', speed: 0.4, life: 0.9, size: 0.02, gravity: -6, drag: 0.3 });
        }
      }, { ease: ease.linear });
      audio.play('thud', { vol: 1.5 });
      app.rig.shake(0.09);
      this.fx.burst({ at: end.clone().setY(end.y - 0.25), count: 26, color: '#9a8a74', kind: 'blood', speed: 0.9, up: 0.6, life: 0.9, size: 0.06, gravity: 0.3 });
      this.fx.burst({ at: end.clone(), count: 20, color: '#6e0606', kind: 'blood', speed: 1.2, up: 0.3, life: 0.9, size: 0.024, gravity: -5 });
      const q1 = f.root.quaternion.clone();
      const r2 = f.root.position.clone();
      await tweens.to(0.22, (k) => {
        f.root.quaternion.copy(q1).premultiply(turn.setFromAxisAngle(axis, Math.sin(k * Math.PI) * 0.25));
        f.root.position.copy(r2).add(V(0, Math.sin(k * Math.PI) * 0.12, 0));
      });
      this.allLook(sv.pos.clone().setY(0.2), player, 0.2);
      sv.alive = false;
      sv.name.visible = false;
      sv.badge.visible = false;
      sv.wardOn = false;
      // A beat where they fell, then they are gone and the table closes up round the living.
      await tweens.wait(0.6);
      this.allLook(null);
      await Promise.all([this.table.vanish(player), ...dropped.map((c) => tweens.to(0.4, (k) => c.root.scale.setScalar(Math.max(0.001, 1 - k)), { ease: ease.inCubic }))]);
      dropped.forEach((c) => c.dispose());
      if (this.spectating === player) {
        this.spectating = null;
        this.spectateNext(1);
      } else await this.table.arrange(this.table.viewer);
      this.refit();
    }
    // The doom red drains away.
    tv.flames.uniforms.uTint.value.setRGB(1, 1, 1);
    const left = this.sync?.alive.length ?? 0;
    void tweens.to(0.6, (k) => {
      app.gfx.grade.u('uDanger').value *= 1 - k;
      app.gfx.chroma.offset.set(0, 0);
    });
    tv.setLightLevel(1);
    if (!mine && left > 1) audio.startMusic();
    if (mine && left > 1) {
      // Watch the rest of the night from the others' seats.
      app.rig.offset.set(0, 0, 0);
      app.rig.targetOffset.set(0, 0, 0);
      this.enterSpectate();
      await tweens.to(0.8, (k) => (app.gfx.grade.u('uFade').value = 0.95 * (1 - k)));
      audio.startMusic();
    }
    await tweens.wait(0.3);
  }

  // ==================================================================== spectating

  /** The player whose seat you watch from (after you are slain, or watching a table). */
  private spectating: PlayerId | null = null;
  private spectateEl: HTMLElement | null = null;

  /** Watch from the living players' seats; arrows (or the arrow keys) switch between them. */
  private enterSpectate(): void {
    if (this.spectateEl) return;
    const prev = h('button', { class: 'spec-arrow', 'aria-label': 'Previous player' }, '‹');
    const next = h('button', { class: 'spec-arrow', 'aria-label': 'Next player' }, '›');
    const name = h('b', { class: 'spec-name' });
    prev.addEventListener('click', () => this.spectateNext(-1));
    next.addEventListener('click', () => this.spectateNext(1));
    this.spectateEl = h('div', { class: 'spectate-bar' }, prev, name, next);
    this.ui.append(this.spectateEl);
    // Your own hand is empty now; its places hold the watched player's (filmed) cards.
    this.hand.lowered = 0;
    this.table.watchedSlot = (i, n) => this.hand.slotWorld(i, n);
    this.spectateNext(1);
  }

  private spectateNext(dir: 1 | -1): void {
    const order = this.seats.filter((s) => !this.isMe(s.id) && this.table.seat(s.id)?.alive).map((s) => s.id);
    if (!order.length || !this.spectateEl) return;
    const i = this.spectating ? order.indexOf(this.spectating) : -1;
    const to = order[(((i < 0 ? (dir > 0 ? -1 : 0) : i) + dir) % order.length + order.length) % order.length];
    this.watchFrom(to);
  }

  /** Sit in a player's chair: their figure steps aside for the camera, their held cards wear a brown film. */
  private watchFrom(id: PlayerId): void {
    const old = this.spectating ? this.table.seat(this.spectating) : null;
    if (old) {
      old.figure.root.visible = true;
      old.watched = false;
      for (const c of old.hand) this.film(c, false);
    }
    this.spectating = id;
    const sv = this.table.seat(id);
    if (!sv) return;
    sv.figure.root.visible = false;
    sv.watched = true;
    const name = this.spectateEl?.querySelector('.spec-name');
    if (name) name.textContent = this.nameOf(id);
    // The table turns so they sit where the camera is: every view looks across the table at the stage.
    this.app.rig.offset.set(0, 0, 0);
    this.app.rig.targetOffset.set(0, 0, 0);
    void this.table.arrange(id, 0.8);
    this.refit();
    void this.app.rig.glide(this.tableStation, 0.6, 0.1);
    audio.play('whoosh', { vol: 0.5 });
  }

  /** A held card seen from its holder's chair: covered in a plain brown film (no peeking at their hand). */
  private film(c: CardMesh, on: boolean): void {
    const ud = c.root.userData as { film?: THREE.Material[] };
    if (on && !ud.film) {
      ud.film = [c.face.material as THREE.Material, c.back.material as THREE.Material, c.edge.material as THREE.Material];
      c.face.material = c.back.material = FILM_MAT;
      c.edge.material = FILM_EDGE;
    } else if (!on && ud.film) {
      [c.face.material, c.back.material, c.edge.material] = ud.film as [THREE.Material, THREE.Material, THREE.Material];
      delete ud.film;
    }
  }

  private onOver(winner: PlayerId | null, winners: PlayerId[], stats: Record<PlayerId, PlayerStats>): void {
    this.phase = 'over';
    this.result = { winner, winners, stats };
    // Online, rebuilt after a reload: the night already ended while we were away. No ledger twice; back to the table.
    if (this.opts.online && tweens.instant) {
      this.backToTable();
      return;
    }
    void showResults(this);
  }

  /** Get up from the table (online: give up the seat). */
  leave(): void {
    const online = this.opts.online;
    if (online && online.state !== 'closed') online.leave();
    this.exit();
  }

  /** Online: back to this table's waiting room for another round. */
  backToTable(): void {
    const online = this.opts.online;
    if (!online || online.state === 'closed') return this.leave();
    online.again();
    this.exit(online);
  }

  private exit(lobby?: OnlineSession): void {
    if (this.disposed || this.leaving) return;
    this.leaving = true;
    void (async () => {
      this.nav.picker.enabled = false;
      await tweens.to(0.6, (k) => (this.app.gfx.grade.u('uFade').value = Math.max(this.app.gfx.grade.u('uFade').value, k)));
      if (this.restarting) return;
      this.nav.app.setScreen(null);
      this.nav.picker.enabled = true;
      this.app.rig.offset.set(0, 0, 0);
      this.app.rig.targetOffset.set(0, 0, 0);
      this.app.rig.snap(this.app.tavern.stations.play);
      this.nav.toPlay(lobby ? { lobby } : undefined);
      audio.startMusic();
      void tweens.to(0.9, (k) => (this.app.gfx.grade.u('uFade').value = 1 - k));
    })();
  }

  // ==================================================================== tutorial

  private tutorial(step: string, d: { player?: PlayerId; card?: Card; target?: PlayerId; cancelled?: boolean } = {}): void {
    if (!this.tut) return;
    const me = this.me;
    const s = this.tutStep;
    const H = (html: string) => this.hint(html);
    switch (step) {
      case 'turn':
        if (this.isMe(this.current) && s === 0) {
          this.tutStep = 1;
          if (this.hoveredOnce) H('During your turn you may play cards. Click the <b>Scrying Orb</b>.');
        } else if (this.isMe(this.current) && s >= 4 && s < 7) {
          this.tutStep = 7;
          H('Cards with the <span class="ico"></span> badge let you choose a mark. Play your <b>Bounty</b> on your rival.');
        } else if (!this.isMe(this.current)) this.hint(null);
        break;
      case 'hovered':
        if (s <= 1 && this.isMe(this.current)) H('During your turn you may play cards. Click the <b>Scrying Orb</b>.');
        break;
      case 'scryEnd':
        if (s <= 2) {
          this.tutStep = 3;
          H('Draw from the deck to end your turn. Click the deck.');
        }
        break;
      case 'drew':
        if (s === 3) {
          this.tutStep = 4;
          H("Safe. It is your rival's turn now…");
        }
        break;
      case 'play':
        if (d.player !== me && d.card?.type === 'pickpocket') H('Your rival is picking your pocket! <b>Parry</b> can be played at any time. Click it now!');
        else if (d.player !== me && d.card?.type === 'slip') H('Your rival slips away without drawing. The Hooded Hand is still waiting on top…');
        break;
      case 'parry':
        if (d.player === me && d.cancelled) H('Parried! Their trick comes to nothing.');
        if (d.player !== me && d.cancelled) H('Your rival parried your Bounty! Now you must draw to end your turn.');
        break;
      case 'aim':
        H('Choose your mark: click your rival.');
        break;
      case 'resolve':
        if (d.player === me && d.card?.type === 'bounty' && d.cancelled) {
          this.tutStep = 8;
          H('You can draw without playing any cards. Draw… and trust your angel.');
        }
        break;
      case 'rescued':
        if (d.player === me) this.tutStep = 9;
        break;
      case 'hidden':
        if (d.player === me) H('Now pray your rival draws it…');
        break;
    }
  }

  // ==================================================================== frame

  private placeCountdown(dx: number): void {
    const d = this.doomMesh;
    if (!d) {
      this.countdownEl.style.left = '50%';
      this.countdownEl.style.top = '45%';
      return;
    }
    const cam = this.app.gfx.camera;
    const v = d.root.getWorldPosition(new THREE.Vector3());
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(cam.quaternion);
    v.addScaledVector(right, dx).project(cam);
    this.countdownEl.style.left = `${((v.x + 1) / 2) * 100}%`;
    this.countdownEl.style.top = `${((1 - v.y) / 2) * 100}%`;
  }

  update(t: number, dt: number): void {
    this.table.update(t, dt);
    this.hand.turnLit = this.isMe(this.current) && !this.iAmDead && this.phase !== 'over' ? 1 : 0;
    this.hand.update(dt);
    // The watched player's cards: under the film, held where your own hand would be (following the camera).
    if (this.spectating) {
      const held = this.table.seat(this.spectating)?.hand ?? [];
      const k = 1 - Math.exp(-14 * dt);
      held.forEach((c, i) => {
        this.film(c, true);
        if (c.animating) return;
        const t = this.table.handSlot(this.spectating!, i, held.length);
        c.root.position.lerp(t.p, k);
        c.root.quaternion.slerp(t.q, k);
        c.root.scale.setScalar(c.root.scale.x + (t.s - c.root.scale.x) * k);
      });
    }
    this.fx.update(dt);
    const now = performance.now();
    // The time left to answer the card just played: a ring above your hand (the one on the table hid under the pile).
    const left = this.windowEnd - now;
    const open = left > 0 && this.phase === 'reaction';
    this.nopeEl.classList.toggle('on', open);
    if (open) {
      const k = left / this.windowLen;
      this.nopeArc.style.strokeDashoffset = String(100 * (1 - k));
      this.nopeEl.classList.toggle('low', k < 0.35);
      this.nopeNum.textContent = (left / 1000).toFixed(1);
    }
    this.table.clock.frac = this.turnEnd && this.turnLen ? clamp((this.turnEnd - now) / this.turnLen, 0, 1) : -1;
    if (this.rescueEnd > now && this.phase === 'rescue') {
      const left = Math.ceil((this.rescueEnd - now) / 1000);
      if (this.countdownEl.textContent !== String(left)) {
        this.countdownEl.textContent = String(left);
        if (left <= 10) audio.play('tick', { vol: 1.5 });
      }
      this.countdownEl.style.opacity = left <= 30 ? '0.9' : '0';
      this.countdownEl.style.transform = `translate(-50%,-50%) scale(${0.55 + 0.04 * Math.sin(t * 8)})`;
      this.placeCountdown(-0.17);
    } else if (this.phase === 'give' && this.giveEnd > now) {
      const left = Math.ceil((this.giveEnd - now) / 1000);
      this.countdownEl.textContent = String(left);
      this.countdownEl.style.opacity = left <= 30 ? '0.6' : '0';
      this.countdownEl.style.left = '50%';
      this.countdownEl.style.top = '30%';
      this.countdownEl.style.transform = 'translate(-50%,-50%) scale(0.45)';
    } else if (this.phase !== 'rescue' && this.countdownEl.style.opacity !== '0' && !this.processing) {
      this.countdownEl.style.opacity = '0';
    }
    if (Math.floor(t * 5) !== Math.floor((t - dt) * 5)) {
      this.table.deckGlowTarget = this.canDraw() ? 1 : 0;
      if (this.idle() && this.phase === 'turn' && this.isMe(this.current)) {
        // Subtle glow on playable cards during your turn.
        this.hand.cards.forEach((c) => {
          if (!c.card) return;
          const d = CARD_DEFS[c.card.type];
          if (d.playable && !this.locked(c.card.type)) this.hand.highlight.add(c.card.id);
        });
        this.hand.softHighlight = true;
      } else this.hand.softHighlight = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearAttention('Your turn');
    this.t.dispose();
    this.offSession?.();
    for (const id of [...this.away.keys()]) this.clearAway(id);
    tweens.instant = false;
    audio.suppressed = false;
    for (const u of this.picks.values()) u();
    for (const u of this.staticPicks) u();
    this.aimPicks.forEach((u) => u());
    removeEventListener('keydown', this.keyHandler);
    this.app.gfx.renderer.domElement.removeEventListener('contextmenu', this.onContext);
    this.hand.dispose();
    this.table.dispose();
    this.fx.group.parent?.remove(this.fx.group);
    // Remove every card and effect this match left in the scene (but never the tavern itself, which an old
    // shape-based heuristic used to catch, leaving the menus in the dark). The camera stays for later matches.
    const scene = this.app.gfx.scene;
    for (const c of [...scene.children]) if (!this.sceneBefore.has(c) && c !== this.app.gfx.camera) scene.remove(c);
    this.doomMesh?.dispose();
    this.scryMeshes.forEach((c) => c.dispose());
    this.claims.forEach((c) => c.mesh.dispose());
    this.ui.remove();
    const g = this.app.gfx.grade;
    g.u('uDanger').value = 0;
    g.u('uHoly').value = 0;
    this.app.gfx.chroma.offset.set(0, 0);
    this.app.tavern.flames.uniforms.uTint.value.setRGB(1, 1, 1);
    this.app.tavern.setLightLevel(1);
    this.app.tavern.setFestive(false);
    [...this.app.tavern.tableCandleFlames, ...this.app.tavern.chandelierFlames].forEach((f) => this.app.tavern.flames.setLit(f, 1));
    this.app.rig.fovKick = 0;
    this.app.rig.sway = 1;
    this.nav.hud.showLeave(false);
    this.nav.hud.onLeave = undefined;
    tweens.scale = 1;
  }
}


/** Two thick light-grey chains crossing a card (the shackle status). viewBox 0 0 100 140. */
const CHAINS_SVG = (() => {
  const link = (x: number, y: number, a: number) => {
    const t = `transform="rotate(${a.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)})"`;
    return (
      `<ellipse cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" rx="10" ry="5.6" ${t} fill="none" stroke="#3a3632" stroke-width="7.5"/>` +
      `<ellipse cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" rx="10" ry="5.6" ${t} fill="none" stroke="#dedad2" stroke-width="4.4"/>`
    );
  };
  const chain = (x0: number, y0: number, x1: number, y1: number) => {
    const n = 10;
    const a = (Math.atan2(y1 - y0, x1 - x0) * 180) / Math.PI;
    return Array.from({ length: n }, (_, i) => link(x0 + ((x1 - x0) * i) / (n - 1), y0 + ((y1 - y0) * i) / (n - 1), a + (i % 2 ? 90 : 0))).join('');
  };
  return `<svg viewBox="0 0 100 140">${chain(-6, 10, 106, 130)}${chain(106, 10, -6, 130)}</svg>`;
})();

/** The plain brown film over the held cards of the player you watch from. */
/** The brown film over a watched player's cards: a darker rim so each card in the fan reads on its own. */
const FILM_MAT = new THREE.MeshBasicMaterial({
  map: paint(128, 180, (ctx, w, h) => {
    ctx.fillStyle = '#140b05';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#5c3a20';
    ctx.beginPath();
    ctx.roundRect(9, 9, w - 18, h - 18, 12);
    ctx.fill();
    ctx.strokeStyle = '#3a2412';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(22, 22, w - 44, h - 44, 8);
    ctx.stroke();
  }),
  // Unlit: the same brown whatever the lamps do.
  color: new THREE.Color(0.85, 0.85, 0.85),
});
const FILM_EDGE = new THREE.MeshBasicMaterial({ color: '#140b05' });

/** A golden ward shield (warded status). */
const WARD_SVG = `<svg viewBox="0 0 100 110"><path d="M50 6 L88 20 L84 62 C80 84 66 96 50 104 C34 96 20 84 16 62 L12 20 Z" fill="#f0c860" stroke="#3a2208" stroke-width="5" stroke-linejoin="round"/><path d="M50 18 L76 28 L73 60 C70 76 61 86 50 92 Z" fill="#fff2c4" opacity="0.65"/></svg>`;
