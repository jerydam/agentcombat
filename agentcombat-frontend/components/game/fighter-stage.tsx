'use client';

import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { FighterSnap, StateMsg } from '@/lib/combat-client';
import {
  drawFighter, lerp, loadFighter, type Drawn, type Fighter, type Limb, type Pose,
} from '@/lib/fighter-puppet';

/**
 * The fight itself, on one canvas.
 *
 * The server decides everything (positions, timing, who got hit). This turns
 * its 20 snapshots a second into 60fps motion: positions are smoothed, and
 * strikes run off the server's own wind-up clock, so a fist is fully
 * stretched at the moment the hit is judged. What you see is what you can
 * block.
 */

export interface FighterStageHandle {
  state(s: StateMsg): void;
  reset(): void;
}

const ARENA = 1000;          // world width; mirrors TUNING in combat/engine.py
const JUMP_MS = 620;
const BODY = 300;            // a fighter is this many world units tall

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const RIFLE = 330;           // art pixels from Orion's hand to the muzzle
const ease = (t: number) => t * t * (3 - 2 * t);

type Move = 'jab' | 'cross' | 'kick' | 'super';

interface Actor {
  x: number;
  shown: boolean;
  walk: number;              // stride phase, advanced by distance covered
  stride: number;            // 0..1, how much of the walk cycle to show
  move: Move;
  count: number;             // strikes thrown, to alternate hands
  windEnds: number;          // server time the current strike lands
  windLen: number;
  struckAt: number;          // server time the last strike landed
  hurtAt: number; hurtPower: number;
  guardAt: number; parryAt: number;
  guard: number;             // 0..1 smoothed
  dead: number;              // local time of the KO
  drawn: Drawn | null;
}

const actor = (x: number): Actor => ({
  x, shown: false, walk: 0, stride: 0, move: 'jab', count: 0, windEnds: -1, windLen: 1,
  struckAt: -9999, hurtAt: -9999, hurtPower: 0, guardAt: -9999, parryAt: -9999,
  guard: 0, dead: 0, drawn: null,
});

const mix = (a: Limb, b: Limb, t: number): Limb => ({
  up: lerp(a.up, b.up, t), lo: lerp(a.lo, b.lo, t), w: lerp(a.w, b.w, t),
  ext: lerp(a.ext ?? 0, b.ext ?? 0, t),
  end: a.end === undefined && b.end === undefined ? undefined
    : lerp(a.end ?? a.lo, b.end ?? b.lo, t),
});

interface Props {
  skins: [string | undefined, string | undefined];
  /** kept over each fighter's head, for damage numbers and effects */
  anchors: React.MutableRefObject<(HTMLDivElement | null)[]>;
}

export const FighterStage = forwardRef<FighterStageHandle, Props>(
  function FighterStage({ skins, anchors }, ref) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const fighters = useRef<(Fighter | null)[]>([null, null]);
    const actors = useRef<Actor[]>([actor(310), actor(690)]);
    const snap = useRef<{ s: StateMsg; at: number; paused: boolean } | null>(null);

    useEffect(() => {
      let live = true;
      skins.forEach((skin, i) => {
        loadFighter(skin).then((f) => { if (live) fighters.current[i] = f; }).catch(() => {});
      });
      return () => { live = false; };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [skins[0], skins[1]]);

    useImperativeHandle(ref, () => ({
      reset() {
        actors.current = [actor(310), actor(690)];
        snap.current = null;
      },
      state(s) {
        const paused = Boolean(s.paused);
        snap.current = { s, at: performance.now(), paused };
        s.fighters.forEach((f, i) => {
          const a = actors.current[i];
          if (f.phase === 'windup' && f.phase_ends_at !== a.windEnds) {
            a.windEnds = f.phase_ends_at;
            a.windLen = Math.max(120, f.phase_ends_at - s.t);
            a.count++;
            a.move = f.attack_kind === 'super' ? 'super'
              : f.attack_kind === 'heavy' ? 'kick' : a.count % 2 ? 'jab' : 'cross';
          }
        });
        for (const e of s.events) {
          const who = actors.current[e.who], other = actors.current[1 - e.who];
          if (!who) continue;
          switch (e.kind) {
            case 'windup': case 'super_start':
              who.windLen = Math.max(120, who.windEnds - e.t);
              break;
            case 'hit': case 'super_hit':
              who.struckAt = e.t; other.hurtAt = e.t;
              other.hurtPower = e.kind === 'super_hit' ? 1.7 : e.attack === 'heavy' ? 1.25 : e.crit ? 1 : 0.7;
              break;
            case 'blocked': case 'super_blocked':   // who = defender
              other.struckAt = e.t; who.guardAt = e.t;
              break;
            case 'parry': case 'super_parried':
              other.struckAt = e.t; who.parryAt = e.t;
              other.hurtAt = e.t; other.hurtPower = 0.9;
              break;
            case 'whiff':
              who.struckAt = e.t;
              break;
            case 'ko':                              // who = the one who fell
              who.dead = performance.now();
              break;
          }
        }
      },
    }));

    useEffect(() => {
      const canvas = canvasRef.current;
      const g = canvas?.getContext('2d');
      if (!canvas || !g) return;
      const layer = document.createElement('canvas');   // one fighter, for tinting
      const lg = layer.getContext('2d')!;
      let raf = 0, last = performance.now();

      const frame = (time: number) => {
        raf = requestAnimationFrame(frame);
        const dt = Math.min(50, time - last);
        last = time;
        // clientWidth, not client rects: the arena is rotated on some phones
        const W = canvas.clientWidth, H = canvas.clientHeight;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
          canvas.width = layer.width = Math.round(W * dpr);
          canvas.height = layer.height = Math.round(H * dpr);
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, canvas.width, canvas.height);
        const cur = snap.current;
        if (!cur || !W || !H) return;
        const now = cur.paused || cur.s.over ? cur.s.t
          : cur.s.t + Math.min(150, time - cur.at);
        // after the bell, animations keep running on the local clock
        const clock = cur.s.over ? cur.s.t + (time - cur.at) : now;

        const unit = (H * 0.57) / BODY;
        const [A, B] = actors.current;
        cur.s.fighters.forEach((f, i) => {
          const a = actors.current[i];
          const target = f.x ?? (i ? 690 : 310);
          if (!a.shown) { a.x = target; a.shown = true; }
          const before = a.x;
          a.x += (target - a.x) * (1 - Math.exp(-dt / 55));
          const moved = (a.x - before) * (i ? -1 : 1);
          a.walk += moved / 34;
          a.stride += ((Math.abs(moved) > dt * 0.03 ? 1 : 0) - a.stride) * Math.min(1, dt / 90);
          a.guard += ((f.blocking || clock - a.guardAt < 180 ? 1 : 0) - a.guard) * Math.min(1, dt / 38);
        });

        // follow the fight when the arena is wider than the screen
        const half = W / unit / 2;
        const mid = half * 2 >= ARENA ? ARENA / 2 : clamp((A.x + B.x) / 2, half, ARENA - half);
        const floor = H * 0.8;
        const sx = (x: number) => W / 2 + (x - mid) * unit;

        // the one attacking is drawn on top
        const front = cur.s.fighters[1].phase === 'windup'
          || (B.struckAt > A.struckAt && cur.s.fighters[0].phase !== 'windup') ? 1 : 0;
        for (const i of [1 - front, front]) {
          const a = actors.current[i], f = cur.s.fighters[i], body = fighters.current[i];
          if (!body) continue;
          const k = (unit * BODY) / body.height;
          const foe = actors.current[1 - i];
          const reach = Math.abs(foe.x - a.x) * unit / k;
          const air = f.jump_started >= 0 ? clamp((clock - f.jump_started) / JUMP_MS) : 0;
          const up = 4 * air * (1 - air);
          const y = floor - up * BODY * 0.27 * unit;
          const won = cur.s.over && cur.s.winner === i;
          const fall = a.dead ? clamp((time - a.dead) / 620) : 0;
          const pose = poseFor(a, f, body, clock, time, reach, up, won, fall);

          // ground shadow
          g.setTransform(dpr, 0, 0, dpr, 0, 0);
          g.fillStyle = `rgba(0,0,0,${0.5 - up * 0.25})`;
          g.beginPath();
          g.ellipse(sx(a.x), floor + 3, unit * (70 - up * 22) * (1 + fall * 0.8), unit * 11, 0, 0, 7);
          g.fill();

          const face = i ? -1 : 1;
          // someone knocked out against the edge still lands on screen
          const headX = sx(a.x) - face * BODY * 0.78 * unit;
          const nudge = Math.max(0, i ? headX - (W - 10) : 10 - headX) * face * fall;
          const place = (c: CanvasRenderingContext2D, dx = 0) => {
            c.setTransform(dpr, 0, 0, dpr, 0, 0);
            c.translate(sx(a.x) + dx + nudge, y);
            c.scale(k * face, k);
            if (fall > 0) {
              // topple backwards, bounce once, stay down
              const t = fall < 0.7 ? ease(fall / 0.7) : 1 - Math.sin((fall - 0.7) / 0.3 * Math.PI) * 0.07;
              c.translate(body.height * 0.3 * t, -78 * t);
              c.rotate(-Math.PI / 2 * 0.97 * t);
            }
          };

          lg.setTransform(1, 0, 0, 1, 0, 0);
          lg.clearRect(0, 0, layer.width, layer.height);
          place(lg);
          a.drawn = drawFighter(lg, body, pose, up > 0 || fall > 0);

          // tints: white when struck, dull when out of breath
          const hurt = clamp(1 - (clock - a.hurtAt) / 130) * (a.hurtPower > 0 ? 1 : 0);
          const parry = clamp(1 - (clock - a.parryAt) / 260);
          const tired = now < f.exhausted_until && !cur.s.over;
          lg.setTransform(1, 0, 0, 1, 0, 0);
          lg.globalCompositeOperation = 'source-atop';
          if (tired) { lg.fillStyle = 'rgba(12,14,22,0.45)'; lg.fillRect(0, 0, layer.width, layer.height); }
          if (parry > 0) { lg.fillStyle = `rgba(90,255,170,${parry * 0.6})`; lg.fillRect(0, 0, layer.width, layer.height); }
          if (hurt > 0) { lg.fillStyle = `rgba(255,255,255,${hurt * 0.8})`; lg.fillRect(0, 0, layer.width, layer.height); }
          lg.globalCompositeOperation = 'source-over';

          const charging = f.phase === 'windup' && f.attack_kind === 'super';
          g.setTransform(1, 0, 0, 1, 0, 0);
          if (charging || clock - a.struckAt < 160 && a.move === 'super') {
            // speed ghosts behind a charging super
            for (const n of [3, 2, 1]) {
              g.globalAlpha = 0.13 * (4 - n);
              g.drawImage(layer, -face * n * 24 * unit * dpr, 0);
            }
            g.globalAlpha = 1;
          }
          // a coloured rim keeps the dark armour readable on a dark stage
          g.shadowColor = body.color;
          g.shadowBlur = (charging ? 34 + Math.sin(time / 40) * 10 : 9) * dpr;
          g.drawImage(layer, 0, 0);
          g.shadowBlur = 0;

          place(g);
          strikeFx(g, a, body, clock);
          if (a.guard > 0.05) shield(g, a, body, clock, parry);

          const el = anchors.current[i];
          if (el) {
            el.style.left = `${sx(a.x) + face * a.drawn.chest[0] * k}px`;
            el.style.top = `${y + a.drawn.chest[1] * k}px`;
          }
        }
      };
      raf = requestAnimationFrame(frame);
      return () => cancelAnimationFrame(raf);
    }, [anchors]);

    return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />;
  },
);

// ------------------------------------------------------------------ poses

/** 0 at rest, negative while cocking back, 1 at full stretch. */
function strikeCurve(a: Actor, f: FighterSnap, clock: number): number {
  if (f.phase === 'windup') {
    const p = clamp(1 - (a.windEnds - clock) / a.windLen);
    const snap = 1 - Math.min(0.4, 130 / a.windLen);   // the last ~130ms is the strike
    return p < snap ? -ease(p / snap) : lerp(-1, 1, Math.pow((p - snap) / (1 - snap), 1.6));
  }
  const since = clock - a.struckAt;
  if (since < 0 || since > 380) return 0;
  return since < 110 ? 1 : 1 - ease((since - 110) / 270);
}

function poseFor(
  a: Actor, f: FighterSnap, body: Fighter, clock: number, time: number,
  reach: number, up: number, won: boolean, fall: number,
): Pose {
  const breath = Math.sin(time / (clock < f.exhausted_until ? 150 : 430) + (a.x > 500 ? 1.7 : 0));
  // guard-up stance; Orion keeps both hands on the rifle
  const near: Limb = body.rifle ? { up: 0, lo: 0, w: 0 } : { up: 68 + breath * 3, lo: -38 + breath * 4, w: 1 };
  const far: Limb = body.rifle ? { up: 0, lo: 0, w: 0 } : { up: 52 - breath * 3, lo: -52 + breath * 4, w: 1 };
  const pose: Pose = {
    lean: 3 + breath * 1.2, head: -2 - breath, dx: 0, dy: 0,
    limbs: {
      near_arm: near, far_arm: far,
      near_leg: { up: 112 + breath, lo: 106 - breath, end: 100, w: 0.55 },
      far_leg: { up: 66 - breath, lo: 92 + breath, end: 62, w: 0.55 },
    },
  };
  const L = pose.limbs;

  // ---- footwork
  const s = a.stride;
  if (s > 0.02 && !up) {
    const c = Math.sin(a.walk), d = Math.cos(a.walk);
    L.near_leg = mix(L.near_leg, { up: 92 - c * 32, lo: 104 - c * 22 + Math.max(0, d) * 34, end: 70, w: 0.95 }, s);
    L.far_leg = mix(L.far_leg, { up: 90 + c * 32, lo: 102 + c * 22 + Math.max(0, -d) * 34, end: 60, w: 0.95 }, s);
    pose.lean += 5 * s;
    if (!body.rifle) { near.up += c * 9 * s; far.up -= c * 9 * s; }
  }

  // ---- jump: tuck, then reach for the floor
  if (up > 0) {
    const tuck = Math.min(1, up * 1.6);
    L.near_leg = mix(L.near_leg, { up: 48, lo: 138, end: 90, w: 1 }, tuck);
    L.far_leg = mix(L.far_leg, { up: 22, lo: 112, end: 60, w: 1 }, tuck);
    pose.lean += 9 * tuck;
  }

  // ---- strikes
  const q = strikeCurve(a, f, clock);
  if (q !== 0) {
    const back = Math.max(0, -q), out = Math.max(0, q);
    // stretch until the glove is on the other fighter's chest
    const stretch = (limb: 'near_arm' | 'far_arm' | 'near_leg', extra = 0) => {
      const part = (n: string) => body.rig[`${limb}_${n}`];
      const own = ['up', 'lo', 'end'].reduce((n, p) =>
        n + Math.hypot(part(p).b[0] - part(p).a[0], part(p).b[1] - part(p).a[1]), 0);
      const from = part('up').a[0] - body.root[0];
      // the rifle's own length does most of the reaching
      const gun = body.rifle && limb === 'near_arm' ? RIFLE : 0;
      return clamp(reach - 70 + extra - from - own - 26 - gun, gun ? 10 : 46, 330);
    };
    if (a.move === 'jab' && !body.rifle) {
      L.far_arm = back ? mix(far, { up: 118, lo: -20, w: 1 }, back)
        : mix(far, { up: 2, lo: -3, w: 1, ext: stretch('far_arm') }, out);
      pose.lean += out * 12 - back * 7;
      pose.dx += out * 26 - back * 10;
    } else if (a.move === 'jab' || a.move === 'cross') {
      const cocked: Limb = { up: 152, lo: body.rifle ? 0 : 24, w: 1 };
      L.near_arm = back ? mix(near, cocked, back * (body.rifle ? 0.5 : 1))
        : mix(near, { up: 3, lo: -2, end: body.rifle ? -14 : -2, w: 1, ext: stretch('near_arm') }, out);
      pose.lean += out * 17 - back * 10;
      pose.dx += out * 34 - back * 14;
    } else if (a.move === 'kick') {
      // chamber the knee, then snap the leg out
      L.near_leg = back ? mix(L.near_leg, { up: 18, lo: 128, end: 60, w: 1 }, back)
        : mix(L.near_leg, { up: -6, lo: -9, end: -58, w: 1, ext: stretch('near_leg') }, out);
      L.far_leg = mix(L.far_leg, { up: 88, lo: 98, end: 60, w: 1 }, Math.max(back, out));
      pose.lean += -out * 24 - back * 8;
      pose.dx += out * 20;
      if (!body.rifle) L.near_arm = mix(near, { up: 128, lo: 78, w: 1 }, Math.max(back, out));
    } else {
      // super: both fists drawn back through the whole wind-up, then released
      const shakeIt = back * Math.sin(time / 18) * 3;
      const fire: Limb = { up: -2, lo: -2, w: 1, ext: stretch('near_arm', 40) };
      L.near_arm = back ? mix(near, { up: 160 + shakeIt, lo: 34, w: body.rifle ? 0.4 : 1 }, back) : mix(near, fire, out);
      if (!body.rifle) {
        L.far_arm = back ? mix(far, { up: 140 + shakeIt, lo: 20, w: 1 }, back)
          : mix(far, { up: 6, lo: 4, w: 1, ext: stretch('far_arm', 40) }, out);
      }
      pose.lean += out * 24 - back * 14;
      pose.dx += out * 50 - back * 18;
      L.near_leg = mix(L.near_leg, { up: 124, lo: 122, end: 96, w: 1 }, Math.abs(q));
      L.far_leg = mix(L.far_leg, { up: 44, lo: 92, end: 60, w: 1 }, Math.abs(q));
    }
  }

  // ---- guard: forearms up in front of the face
  if (a.guard > 0.01) {
    if (!body.rifle) {
      L.near_arm = mix(L.near_arm, { up: 24, lo: -82, w: 1 }, a.guard);
      L.far_arm = mix(L.far_arm, { up: 14, lo: -86, w: 1 }, a.guard);
    }
    pose.lean -= 6 * a.guard;
    pose.dy += 12 * a.guard;
  }

  // ---- taking a hit: snap back, then recover
  const since = clock - a.hurtAt;
  if (since >= 0 && since < 420) {
    const h = a.hurtPower * (since < 60 ? since / 60 : 1 - ease((since - 60) / 360));
    pose.lean -= 26 * h; pose.head -= 20 * h; pose.dx -= 30 * h;
    if (!body.rifle) {
      L.near_arm = mix(L.near_arm, { up: 60, lo: 12, w: 1 }, Math.min(1, h));
      L.far_arm = mix(L.far_arm, { up: 28, lo: -8, w: 1 }, Math.min(1, h));
    }
  }

  // ---- dizzy after being parried, or gasping
  if (clock < f.staggered_until) {
    pose.lean += Math.sin(time / 90) * 9 - 6; pose.head += Math.sin(time / 70) * 12;
    if (!body.rifle) { L.near_arm = mix(L.near_arm, { up: 96, lo: 74, w: 1 }, 0.8); L.far_arm = mix(L.far_arm, { up: 84, lo: 62, w: 1 }, 0.8); }
  } else if (clock < f.exhausted_until) {
    pose.lean += 14; pose.head += 14 + breath * 4; pose.dy += 6 + breath * 3;
    if (!body.rifle) { L.near_arm = mix(L.near_arm, { up: 84, lo: 66, w: 1 }, 0.9); L.far_arm = mix(L.far_arm, { up: 72, lo: 60, w: 1 }, 0.9); }
  }

  if (fall > 0) {
    L.near_arm = mix(L.near_arm, { up: 118, lo: 96, w: body.rifle ? 0.3 : 1 }, fall);
    L.far_arm = mix(L.far_arm, { up: 20, lo: -10, w: body.rifle ? 0 : 1 }, fall);
    L.near_leg = mix(L.near_leg, { up: 100, lo: 128, end: 100, w: 1 }, fall);
    pose.lean *= 1 - fall;
  } else if (won) {
    const cheer = ease(clamp((clock - a.struckAt - 300) / 350));
    if (!body.rifle) L.near_arm = mix(L.near_arm, { up: -62, lo: -84 + breath * 6, w: 1 }, cheer);
    pose.head -= 7 * cheer;
    pose.lean -= 5 * cheer;
  }
  return pose;
}

// ---------------------------------------------------------------- effects

/** A streak behind the fist or foot, and a flash where it lands. */
function strikeFx(g: CanvasRenderingContext2D, a: Actor, body: Fighter, clock: number) {
  const since = clock - a.struckAt;
  if (!a.drawn || since < 0 || since > 170) return;
  const t = since / 170;
  const limb = a.move === 'kick' ? 'near_leg' : a.move === 'jab' && !body.rifle ? 'far_arm' : 'near_arm';
  let [x, y] = a.drawn.hands[limb];
  if (body.rifle && limb === 'near_arm') x += RIFLE;
  const big = a.move === 'super' ? 2.1 : a.move === 'kick' ? 1.35 : 1;
  g.save();
  g.globalCompositeOperation = 'lighter';
  g.globalAlpha = 1 - t;
  const streak = g.createLinearGradient(x - 230 * big, y, x, y);
  streak.addColorStop(0, 'transparent');
  streak.addColorStop(1, body.color);
  g.fillStyle = streak;
  g.beginPath();
  g.moveTo(x, y - 26 * big); g.lineTo(x - 230 * big, y); g.lineTo(x, y + 26 * big);
  g.fill();
  g.translate(x, y);
  g.rotate(a.count);
  g.fillStyle = '#fff';
  g.beginPath();
  for (let n = 0; n < 16; n++) {
    const r = (n % 2 ? 16 : 62 + (n % 3) * 16) * big * (0.5 + t * 0.7);
    g.lineTo(Math.cos((n / 16) * Math.PI * 2) * r, Math.sin((n / 16) * Math.PI * 2) * r);
  }
  g.fill();
  g.restore();
}

function shield(
  g: CanvasRenderingContext2D, a: Actor, body: Fighter, clock: number, parry: number,
) {
  if (!a.drawn) return;
  const hit = clamp(1 - (clock - a.guardAt) / 200);
  const [x, y] = a.drawn.chest;
  g.save();
  g.globalCompositeOperation = 'lighter';
  g.globalAlpha = a.guard * (0.55 + hit * 0.45);
  g.strokeStyle = parry > 0 ? '#5affaa' : body.color;
  for (const [r, w] of [[176, 9], [190, 3]]) {
    g.lineWidth = w + hit * 12;
    g.beginPath();
    g.arc(x - 20, y + 20, r, -1.05, 1.05);
    g.stroke();
  }
  g.restore();
}
