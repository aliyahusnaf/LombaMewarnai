import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Check, LogIn, Play, Users, X, Rocket, Crown } from "lucide-react";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

/**
 * Color Clues – ONLINE Multiplayer (Hues & Cues style)
 * Fixed version with proper game logic flow and Supabase integration
 * 
 * Setup deps:
 *   npm i react react-dom framer-motion lucide-react
 *   npm i -D vite @vitejs/plugin-react typescript @types/react @types/react-dom
 *   npm i @supabase/supabase-js
 */

// --------------------------- Types & Helpers --------------------------- //

type Player = { id: string; name: string; color: string; score: number };

type Coords = { r: number; c: number };

type Guess = { playerId: string; phase: 1 | 2; coords: Coords };

type Phase = "lobby" | "chooseOptions" | "clue1" | "guess1" | "clue2" | "guess2" | "reveal";

type GameState = {
  roomId: string;
  players: Player[];
  turnIdx: number;
  round: number;
  phase: Phase;
  secret: Coords | null;
  options: Coords[]; // 4 choices for clue giver
  clue1: string;
  clue2: string;
  guesses: Guess[];
  clueLog: string[];
  hostId: string | null;
  rev: number; // monotonically increasing revision for sync
  maxRounds: number;
};

function uid() { return Math.random().toString(36).slice(2, 10); }
function clamp(n: number, lo: number, hi: number) { return Math.max(lo, Math.min(hi, n)); }
function chebyshev(a: Coords, b: Coords) { return Math.max(Math.abs(a.r - b.r), Math.abs(a.c - b.c)); }

const ROWS = 16; // A..P
const COLS = 30; // 1..30
const ROW_LABELS = Array.from({ length: ROWS }, (_, i) => String.fromCharCode("A".charCodeAt(0) + i));
const COL_LABELS = Array.from({ length: COLS }, (_, i) => String(i + 1));

function hslToHex(h: number, s: number, l: number) {
  s /= 100; l /= 100; const k = (n: number) => (n + h / 30) % 12; const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (x: number) => Math.round(255 * x).toString(16).padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`;
}
function colorAt(r: number, c: number) {
  const hue = (c / (COLS - 1)) * 360; // across columns
  const light = 18 + (r / (ROWS - 1)) * 64; // down rows
  const sat = 92 - Math.abs((r / (ROWS - 1)) * 100 - 50) * 0.5; // vivid mid rows
  return hslToHex(hue, sat, light);
}
function pick4Options(): Coords[] {
  const set = new Set<string>();
  const opts: Coords[] = [];
  while (opts.length < 4) {
    const r = Math.floor(Math.random() * ROWS);
    const c = Math.floor(Math.random() * COLS);
    const key = r + "," + c; if (!set.has(key)) { set.add(key); opts.push({ r, c }); }
  }
  return opts;
}

// ----------------------------- SUPABASE -------------------------------- //

let supabase: SupabaseClient | null = null;

// Ambil dari env (Vite), dengan fallback kalau nanti kamu pakai Next
const SUPA_URL =
  import.meta.env?.VITE_SUPABASE_URL ||
  (typeof process !== 'undefined' && (process as any).env?.NEXT_PUBLIC_SUPABASE_URL);

const SUPA_KEY =
  import.meta.env?.VITE_SUPABASE_ANON_KEY ||
  (typeof process !== 'undefined' && (process as any).env?.NEXT_PUBLIC_SUPABASE_ANON_KEY);

export async function ensureSupabase(): Promise<boolean> {
  if (supabase) return true;
  const url = SUPA_URL;
  const key = SUPA_KEY;

  if (!url || !key) {
    console.error('Supabase ENV missing', { url, hasKey: !!key });
    return false;
  }
  try {
    const { createClient } = await import('@supabase/supabase-js');
    supabase = createClient(url as string, key as string);
    console.log('Supabase client created');
    return true;
  } catch (e) {
    console.error('createClient failed', e);
    return false;
  }
}

export { supabase };
// ----------------------------- SUPABASE (CAS) ----------------------------- //

type ServerRow = { state: GameState; rev: number };

async function supaLoadFull(roomId: string): Promise<ServerRow | null> {
  if (!(await ensureSupabase()) || !supabase) return null;
  const { data, error } = await supabase
    .from('rooms')
    .select('state, rev')
    .eq('id', roomId)
    .single();
  if (error) return null;
  return data as unknown as ServerRow;
}

async function supaCreateIfMissing(roomId: string, initial: GameState) {
  if (!(await ensureSupabase()) || !supabase) return false;
  try {
    await supabase
      .from('rooms')
      .insert({ id: roomId, state: initial, rev: 0 }); // tanpa .select().single()
    return true;
  } catch (e) {
    console.error('insert rooms failed', e);
    return false;
  }
}


// CAS update: only if rev matches
async function supaSaveCAS(roomId: string, next: GameState, expectedRev: number) {
  if (!(await ensureSupabase()) || !supabase) return { ok:false as const, data:null };

  const { data, error } = await supabase
    .from('rooms')
    .update({
      state: next,
      rev: expectedRev + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', roomId)
    .eq('rev', expectedRev)
    .select('state, rev')
    .single();

  if (error || !data) return { ok:false as const, data:null };
  return { ok:true as const, data: data as unknown as ServerRow };
}

// ambil snapshot → apply mutasi → CAS; kalau kalah balapan → refetch sekali
async function mutateServer(roomId: string, mut: (s: GameState)=>GameState) {
  const cur = await supaLoadFull(roomId);
  if (!cur) return null;
  const next = mut(cur.state);
  const res = await supaSaveCAS(roomId, { ...next, rev: cur.rev + 1 }, cur.rev);
  if (res.ok) return res.data;
  return await supaLoadFull(roomId); // sync ulang kalau race
}

function supaSubscribe(roomId: string, onServer: (s: GameState)=>void) {
  ensureSupabase().then(() => {
    if (!supabase) return;
    const ch = supabase
      .channel('room:' + roomId)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'rooms', filter: `id=eq.${roomId}` },
        (p: any) => { if (p?.new?.state) onServer(p.new.state as GameState); }
      )
      .subscribe();
    (supaSubscribe as any)._off = () => supabase && supabase.removeChannel(ch);
  });
  return () => { const off = (supaSubscribe as any)._off; if (off) off(); };
}

// ----------------------------- Main App -------------------------------- //

export default function App() {
  const [roomId, setRoomId] = useState("public-room");
  const [me, setMe] = useState<Player | null>(null);

  const [state, setState] = useState<GameState>({
    roomId,
    players: [],
    turnIdx: 0,
    round: 1,
    phase: "lobby",
    secret: null,
    options: [],
    clue1: "",
    clue2: "",
    guesses: [],
    clueLog: [],
    hostId: null,
    rev: 0,
    maxRounds: 5,
  });

  // ----------------------------- Realtime ------------------------------ //
  useEffect(() => {
    let unsub: (() => void) | null = null;
    let closed = false;
  
    (async () => {
      const ok = await ensureSupabase();
      if (!ok) return;
  
      // load snapshot
      let row = await supaLoadFull(roomId);
  
      // kalau belum ada row → create sekali
      if (!row) {
        const initialState: GameState = {
          ...state,
          roomId,
          rev: 0,
          players: [],
          turnIdx: 0,
          round: 1,
          phase: "lobby",
          secret: null,
          options: [],
          clue1: "",
          clue2: "",
          guesses: [],
          clueLog: [],
          hostId: null,
          maxRounds: 5,
        };
        await supaCreateIfMissing(roomId, initialState);
        row = await supaLoadFull(roomId);
      }
  
      if (row && !closed) {
        setState(row.state); // **replace** dari server
      }
  
      // subscribe realtime (replace state tiap ada update)
      unsub = supaSubscribe(roomId, (remote) => {
        setState(remote);
      });
    })();
  
    return () => { closed = true; unsub?.(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);
  
  

  const players = state.players;
  const clueGiver = players[state.turnIdx] || null;
  const nonGivers = useMemo(() => players.filter((p) => p.id !== clueGiver?.id), [players, clueGiver?.id]);

  // ----------------------------- Lobby --------------------------------- //
  // helper samakan nama
  function getTabId() {
    const key = 'tabId';
    let id = sessionStorage.getItem(key);
    if (!id) { id = crypto.randomUUID?.() ?? uid(); sessionStorage.setItem(key, id); }
    return id;
  }
  
  function getPerTabPlayerId(roomId: string) {
    const key = `playerId:${roomId}:${getTabId()}`; // per room + per tab
    let id = sessionStorage.getItem(key);
    if (!id) { id = crypto.randomUUID?.() ?? uid(); sessionStorage.setItem(key, id); }
    return { id, key }; // balikin key biar bisa dipakai kalau mau reset
  }
  
  function normName(x: string) {
    return x.trim().toLowerCase().replace(/\s+/g, " ");
  }  
  function getStablePlayerId() {
    const key = 'playerId';
    let id = localStorage.getItem(key);
    if (!id) {
      id = uid(); // atau crypto.randomUUID?.() ?? uid()
      localStorage.setItem(key, id);
    }
    return id; // <-- selalu string
  }
  async function join(name: string, color: string) {
    const { id: myId } = getPerTabPlayerId(roomId); // per-tab player id
    const nm = normName(name);
  
    // (opsional) ambil snapshot dulu, biar bisa tentukan logic klaim
    const snap = await supaLoadFull(roomId);
    const s = snap?.state ?? state;
  
    // PRIORITAS KLAIM:
    // 1) kalau playerId ini sudah ada → update in-place (jaga kursi tab ini)
    // 2) kalau TIDAK ada playerId & ada nama sama → CLAiM by name (first-use)
    // 3) selain itu → tambah pemain baru
    const idxById   = s.players.findIndex(p => p.id === myId);
    const idxByName = s.players.findIndex(p => normName(p.name) === nm);
  
    setMe({ id: myId, name, color, score: idxByName >= 0 ? s.players[idxByName].score : 0 });
  
    await mutateServer(roomId, (cur) => {
      const players = [...cur.players];
  
      if (idxById >= 0) {
        // (1) playerId tab ini sudah ada → update nama/warna di tempat
        const old = players[idxById];
        players[idxById] = { ...old, id: myId, name, color };
        const hostId = cur.hostId === old.id ? myId : cur.hostId;
        return { ...cur, players, hostId };
      }
  
      if (idxById < 0 && idxByName >= 0) {
        // (2) first time di tab ini, klaim kursi nama yg sama (RECLAIM by name)
        const old = players[idxByName];
        players[idxByName] = { ...old, id: myId, name, color }; // ganti ID ke id per-tab ini
        const hostId = cur.hostId === old.id ? myId : cur.hostId;
        return { ...cur, players, hostId };
      }
  
      // (3) benar-benar baru → push
      const mePlayer: Player = { id: myId, name, color, score: 0 };
      return {
        ...cur,
        players: [...players, mePlayer],
        hostId: cur.hostId ?? myId,
      };
    }).then(row => { if (row) setState(row.state); });
  }
  
  function startGame() {
    if (players.length < 2 || !me || me.id !== state.hostId) return;
  
    mutateServer(roomId, (s) => ({
      ...s,
      turnIdx: Math.floor(Math.random() * s.players.length),
      round: 1,
      phase: "chooseOptions",
      options: pick4Options(),
      secret: null,
      clue1: "",
      clue2: "",
      guesses: [],
      clueLog: [],
    })).then(row => { if (row) setState(row.state); });
  }  

  // ----------------------------- Flow ---------------------------------- //
  function pickSecret(coords: Coords) {
    if (!clueGiver || me?.id !== clueGiver.id) return;
    mutateServer(roomId, (s) => ({
      ...s,
      secret: coords,
      phase: "clue1",
    })).then(row => { if (row) setState(row.state); });
  }  
  
  function setClue(which: 1 | 2, text: string) {
    setState((s) => ({ ...s, [which === 1 ? "clue1" : "clue2"]: text }));
  }
  function shareClue(which: 1 | 2) {
    const text = (which === 1 ? state.clue1 : state.clue2).trim();
    if (!text) return;
  
    mutateServer(roomId, (s) => ({
      ...s,
      clueLog: [...s.clueLog, `${(s.players[s.turnIdx]?.name) ?? 'Player'}: ${text}`],
      phase: which === 1 ? "guess1" : "guess2",
    })).then(row => { if (row) setState(row.state); });
  }  
  
  function placeGuess(r: number, c: number) {
    if (!me || me.id === clueGiver?.id) return;
    if (!(state.phase === "guess1" || state.phase === "guess2")) return;
  
    const ph: 1 | 2 = state.phase === "guess1" ? 1 : 2;
  
    mutateServer(roomId, (s) => {
      const tileTaken = s.guesses.some(g => g.phase === ph && g.coords.r === r && g.coords.c === c && g.playerId !== me.id);
      if (tileTaken) return s;
  
      const others = s.guesses.filter((g) => !(g.playerId === me.id && g.phase === ph));
      return { ...s, guesses: [...others, { playerId: me.id, phase: ph, coords: { r, c } }] };
    }).then(row => { if (row) setState(row.state); });
  }  
  
  function everyoneGuessedThisPhase() {
    const ph: 1 | 2 = state.phase === "guess1" ? 1 : 2;
    const need = new Set(nonGivers.map((p) => p.id));
    for (const g of state.guesses) {
      if (g.phase === ph) need.delete(g.playerId);
    }
    const result = need.size === 0 && nonGivers.length > 0;
    console.log('Everyone guessed check:', { phase: ph, needed: need.size, nonGivers: nonGivers.length, result });
    return result;
  }
  
  function toClue2() {
    if (me?.id !== clueGiver?.id) return;
    mutateServer(roomId, (s) => ({ ...s, phase: "clue2" }))
      .then(row => { if (row) setState(row.state); });
  }  

  function scoreAndReveal() {
    if (me?.id !== clueGiver?.id || !state.secret) return;
  
    mutateServer(roomId, (s) => {
      if (!s.secret) return s;
  
      const inc: Record<string, number> = {};
      let giver = 0;
  
      for (const g of s.guesses) {
        const d = chebyshev(g.coords, s.secret);
        if (d <= 2) giver += 1;
        if (d === 0) inc[g.playerId] = (inc[g.playerId] || 0) + 3;
        else if (d === 1) inc[g.playerId] = (inc[g.playerId] || 0) + 2;
        else if (d === 2) inc[g.playerId] = (inc[g.playerId] || 0) + 1;
      }
  
      const nextPlayers = s.players.map((p, i) =>
        i === s.turnIdx
          ? { ...p, score: p.score + giver }
          : { ...p, score: p.score + (inc[p.id] || 0) }
      );
  
      return { ...s, players: nextPlayers, phase: "reveal" };
    }).then(row => { if (row) setState(row.state); });
  }  
  
  function nextTurn() {
    mutateServer(roomId, (s) => {
      if (s.players.length === 0) return s;
  
      const isLastPlayer = (s.turnIdx + 1) % s.players.length === 0;
      const nextRound = isLastPlayer ? s.round + 1 : s.round;
  
      if (nextRound > s.maxRounds) {
        return {
          ...s,
          phase: "lobby",
          round: 1,
          turnIdx: 0,
          secret: null,
          options: [],
          clue1: "",
          clue2: "",
          guesses: [],
          clueLog: [],
        };
      }
  
      return {
        ...s,
        turnIdx: (s.turnIdx + 1) % s.players.length,
        round: nextRound,
        phase: "chooseOptions",
        options: pick4Options(),
        secret: null,
        clue1: "",
        clue2: "",
        guesses: [],
        clueLog: [],
      };
    }).then(row => { if (row) setState(row.state); });
  }
  

  // ----------------------------- Board --------------------------------- //
  const boardRef = useRef<HTMLDivElement | null>(null);
  const [hover, setHover] = useState<{ r: number; c: number; hex: string } | null>(null);

  function Board({ mode }: { mode: "none" | "options" | "guess" }) {
    // Build map of piles per tile
    const piles: Record<string, Guess[]> = useMemo(() => {
      const m: Record<string, Guess[]> = {};
      for (const g of state.guesses) {
        const key = g.coords.r + "," + g.coords.c; 
        (m[key] ||= []).push(g);
      }
      return m;
    }, [state.guesses]);

    return (
      <div className="relative w-full max-w-[1040px] mx-auto">
        {/* column labels */}
        <div className="grid" style={{ gridTemplateColumns: `40px repeat(${COLS}, minmax(0, 1fr))` }}>
          <div />
          {COL_LABELS.map((c) => (<div key={c} className="text-center text-xs font-semibold py-1">{c}</div>))}
        </div>

        <div className="grid" style={{ gridTemplateColumns: `40px repeat(${COLS}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${ROWS}, minmax(0, 26px))` }}>
          {ROW_LABELS.map((label, r) => (
            <React.Fragment key={label}>
              <div className="flex items-center justify-center text-xs font-semibold">{label}</div>
              {Array.from({ length: COLS }).map((_, c) => {
                const hex = colorAt(r, c);
                const tileKey = r + "," + c;
                const pile = piles[tileKey] || [];
                const isSecret = state.secret && state.secret.r === r && state.secret.c === c && state.phase === "reveal";

                const canChoose = mode === "options" && !!state.options.find((o) => o.r === r && o.c === c) && me?.id === clueGiver?.id;
                const canGuess = mode === "guess" && me && me.id !== clueGiver?.id;

                const onClick = () => {
                  if (canChoose) pickSecret({ r, c });
                  else if (canGuess) placeGuess(r, c);
                };

                return (
                  <button 
                    key={c} 
                    style={{ backgroundColor: hex }} 
                    className={`relative border border-black ${canChoose || canGuess ? 'hover:opacity-80 cursor-pointer' : ''}`}
                    onClick={onClick} 
                    onMouseEnter={() => setHover({ r, c, hex })} 
                    onMouseLeave={() => setHover(null)} 
                    title={`${hex.toUpperCase()}  ${ROW_LABELS[r]}-${c + 1}`}
                  >
                    {/* piles */}
                    {pile.length > 0 && (
                      <div className="absolute inset-0 pointer-events-none">
                        {pile.map((g, i) => {
                          const player = players.find((p) => p.id === g.playerId);
                          const size = 10; const step = 3; const off = i * step;
                          const style: React.CSSProperties = { 
                            width: size, 
                            height: size, 
                            left: 2 + off, 
                            top: 2 + off, 
                            backgroundColor: player?.color || '#fff', 
                            border: g.phase === 1 ? '2px solid white' : '2px solid black', 
                            borderRadius: '9999px', 
                            position: 'absolute', 
                            boxShadow: '0 0 0 1px rgba(0,0,0,0.6)' 
                          };
                          return <div key={i} style={style} />;
                        })}
                      </div>
                    )}

                    {/* secret mark when reveal */}
                    {isSecret && <div className="absolute inset-1 border-4 border-yellow-400 bg-yellow-200/50" />}
                  </button>
                );
              })}
            </React.Fragment>
          ))}
        </div>

        {/* options overlay for clue giver */}
        <AnimatePresence>
          {state.phase === "chooseOptions" && me?.id === clueGiver?.id && (
            <motion.div 
              initial={{ opacity: 0 }} 
              animate={{ opacity: 1 }} 
              exit={{ opacity: 0 }} 
              className="absolute inset-0 bg-black/50 flex items-center justify-center z-10"
            >
              <motion.div 
                initial={{ scale: 0.9 }} 
                animate={{ scale: 1 }} 
                className="bg-white rounded-xl p-6 w-full max-w-sm shadow-xl"
              >
                <div className="text-lg font-semibold mb-2">Choose Your Secret Color</div>
                <div className="text-sm mb-4 text-gray-600">Pick one of these 4 options:</div>
                <div className="grid grid-cols-2 gap-3">
                  {state.options.map((o, i) => (
                    <button 
                      key={i} 
                      onClick={() => pickSecret(o)} 
                      className="rounded-lg border-2 border-gray-200 p-3 flex items-center gap-3 hover:border-blue-400 hover:shadow-md transition-all"
                    >
                      <span 
                        className="inline-block w-8 h-8 rounded border border-gray-300" 
                        style={{ background: colorAt(o.r, o.c) }} 
                      />
                      <span className="text-sm font-mono">{ROW_LABELS[o.r]}-{o.c + 1}</span>
                    </button>
                  ))}
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {hover && (
          <div className="mt-2 text-xs font-mono text-center text-gray-600">
            {hover.hex.toUpperCase()} • {ROW_LABELS[hover.r]}-{hover.c + 1}
          </div>
        )}
      </div>
    );
  }

  // ------------------------------- UI --------------------------------- //
  const [loginOpen, setLoginOpen] = useState(true);
  useEffect(() => { if (me) setLoginOpen(false); }, [me]);

  const mode: "none" | "options" | "guess" = 
    !me ? "none" : 
    me.id === clueGiver?.id ? 
      (state.phase === "chooseOptions" ? "options" : "none") : 
      (state.phase === "guess1" || state.phase === "guess2") ? "guess" : "none";

  // Debug info
  console.log('Current state:', {
    phase: state.phase,
    clueGiver: clueGiver?.name,
    me: me?.name,
    playersCount: players.length,
    mode
  });

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-purple-50 text-gray-900">
      {/* Header */}
      <div className="sticky top-0 z-10 bg-white/90 backdrop-blur-sm border-b border-gray-200 shadow-sm">
        <div className="max-w-7xl mx-auto flex items-center gap-6 p-4">
          <div className="flex items-center gap-3">
            <Users size={20} className="text-blue-600" />
            <span className="font-semibold text-lg">
              {clueGiver?.name || "Waiting..."}
            </span>
            {state.hostId === clueGiver?.id && <Crown size={18} className="text-yellow-500"/>}
          </div>
          
          {clueGiver && (
            <>
              <div 
                className="w-6 h-6 rounded-full border-2 border-white shadow-sm" 
                style={{ backgroundColor: clueGiver.color }} 
              />
              <div className="text-sm font-medium text-gray-600">
                {clueGiver.score} pts
              </div>

              {/* SECRET REMINDER for clue giver */}
              {me && me.id === clueGiver.id && state.secret && (
                <div
                  className="ml-3 flex items-center gap-2 px-2 py-1 rounded-lg border border-gray-200 bg-white shadow-sm"
                  title="Secret color (hanya kamu yang lihat)"
                >
                  <span
                    className="inline-block w-4 h-4 rounded border"
                    style={{ backgroundColor: colorAt(state.secret.r, state.secret.c) }}
                  />
                  <span className="font-mono text-xs">
                    {colorAt(state.secret.r, state.secret.c).toUpperCase()} • {ROW_LABELS[state.secret.r]}-{state.secret.c + 1}
                  </span>
                </div>
              )}
            </>
          )}
          
          <div className="ml-auto flex items-center gap-4">
            <div className="text-sm font-medium px-3 py-1 bg-blue-100 text-blue-700 rounded-full">
              Round {state.round}/{state.maxRounds}
            </div>
            <div className="text-sm font-medium px-3 py-1 bg-green-100 text-green-700 rounded-full">
              {state.phase === 'lobby' ? 'Lobby' : 
               state.phase === 'chooseOptions' ? 'Choosing Secret' : 
               state.phase === 'clue1' ? 'Writing Clue 1' : 
               state.phase === 'guess1' ? 'Guessing Round 1' : 
               state.phase === 'clue2' ? 'Writing Clue 2' : 
               state.phase === 'guess2' ? 'Guessing Round 2' : 
               'Revealing & Scoring'}
            </div>
          </div>
        </div>
      </div>

      {/* Body */}
      <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-[280px_minmax(0,1fr)_280px] gap-6 p-6">
        {/* Players Panel */}
        <aside className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
          <div className="font-semibold text-lg mb-3 flex items-center gap-2">
            <Users size={18} />
            Players ({players.length})
          </div>
          <div className="space-y-3">
            {players.map((p, idx) => (
              <div 
                key={p.id} 
                className={`flex items-center justify-between p-2 rounded-lg ${
                  idx === state.turnIdx ? 'bg-blue-50 border border-blue-200' : 'bg-gray-50'
                }`}
              >
                <div className="flex items-center gap-3">
                  <span 
                    className="w-4 h-4 rounded-full border border-gray-300" 
                    style={{ backgroundColor: p.color }} 
                  />
                  <span className="font-medium">{p.name}</span>
                  {p.id === me?.id && <span className="text-xs text-blue-600">(You)</span>}
                  {idx === state.turnIdx && <span className="text-xs text-orange-600">(Turn)</span>}
                </div>
                <span className="text-sm font-semibold text-gray-600">{p.score}pts</span>
              </div>
            ))}
            {players.length === 0 && (
              <div className="text-sm text-gray-500 text-center py-4">No players yet</div>
            )}
          </div>
          
          {state.phase === 'lobby' && me?.id === state.hostId && (
            <button 
              className="mt-4 w-full px-4 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors" 
              disabled={players.length < 2} 
              onClick={startGame}
            >
              <Rocket size={16} className="inline mr-2"/>
              Start Game ({players.length >= 2 ? 'Ready!' : `Need ${2 - players.length} more`})
            </button>
          )}
          
          <div className="mt-4 pt-3 border-t border-gray-200">
            <div className="text-xs text-gray-500 mb-3">
              Room: <span className="font-mono font-medium">{state.roomId}</span>
            </div>
          </div>
        </aside>

        {/* Main Game Board */}
        <main className="bg-white rounded-xl border border-gray-200 shadow-sm p-6">
          <Board mode={mode} />

          {/* Game Controls */}
          <div className="mt-6 space-y-4">
            {/* Clue Input Phase */}
            {me && me.id === clueGiver?.id && state.phase === 'clue1' && (
              <div className="flex flex-col gap-3">
                <label className="text-sm font-medium text-gray-700">
                  First Clue:
                </label>
                <div className="flex gap-3">
                  <input 
                    className="flex-1 border border-gray-300 rounded-lg px-4 py-2 focus:ring-2 focus:ring-blue-500 focus:border-transparent" 
                    placeholder="Enter your first clue..." 
                    value={state.clue1} 
                    onChange={(e) => setClue(1, e.target.value)} 
                  />
                  <button 
                    className="px-6 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors" 
                    disabled={!state.secret || !state.clue1.trim()} 
                    onClick={() => shareClue(1)}
                  >
                    <Play size={16} className="inline mr-2"/>
                    Send Clue
                  </button>
                </div>
              </div>
            )}

            {me && me.id === clueGiver?.id && state.phase === 'clue2' && (
              <div className="flex flex-col gap-3">
                <label className="text-sm font-medium text-gray-700">
                  Second Clue:
                </label>
                <div className="flex gap-3">
                  <input 
                    className="flex-1 border border-gray-300 rounded-lg px-4 py-2 focus:ring-2 focus:ring-blue-500 focus:border-transparent" 
                    placeholder="Enter your second clue..." 
                    value={state.clue2} 
                    onChange={(e) => setClue(2, e.target.value)} 
                  />
                  <button 
                    className="px-6 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors" 
                    disabled={!state.clue2.trim()} 
                    onClick={() => shareClue(2)}
                  >
                    <Play size={16} className="inline mr-2"/>
                    Send Clue
                  </button>
                </div>
              </div>
            )}

            {/* Transition Controls */}
            <div className="flex justify-center">
              {me && me.id === clueGiver?.id && state.phase === 'guess1' && (
                <button 
                  className="px-6 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors" 
                  disabled={!everyoneGuessedThisPhase()} 
                  onClick={toClue2}
                >
                  Continue to Second Clue
                </button>
              )}
              
              {me && me.id === clueGiver?.id && state.phase === 'guess2' && (
                <button 
                  className="px-6 py-2 rounded-lg bg-purple-600 hover:bg-purple-700 text-white font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors" 
                  disabled={!everyoneGuessedThisPhase()} 
                  onClick={scoreAndReveal}
                >
                  Reveal & Score
                </button>
              )}
              
              {state.phase === 'reveal' && (
                <button 
                  className="px-6 py-2 rounded-lg bg-gray-800 hover:bg-gray-900 text-white font-medium transition-colors" 
                  onClick={nextTurn}
                >
                  Next Turn
                </button>
              )}
            </div>

            {/* Game Status Messages */}
            <div className="text-center text-sm text-gray-600">
              {state.phase === 'chooseOptions' && me?.id === clueGiver?.id && (
                <p>🎯 Choose your secret color from the 4 options above</p>
              )}
              {state.phase === 'chooseOptions' && me?.id !== clueGiver?.id && (
                <p>⏳ Waiting for {clueGiver?.name} to choose their secret color...</p>
              )}
              {state.phase === 'clue1' && me?.id === clueGiver?.id && (
                <p>✍️ Write your first clue to help others find your color</p>
              )}
              {state.phase === 'clue1' && me?.id !== clueGiver?.id && (
                <p>⏳ Waiting for {clueGiver?.name} to write the first clue...</p>
              )}
              {state.phase === 'guess1' && me?.id !== clueGiver?.id && (
                <p>🎲 Double click on the board to make your first guess!</p>
              )}
              {state.phase === 'guess1' && me?.id === clueGiver?.id && (
                <p>👀 Watching players make their first guesses... ({state.guesses.filter(g => g.phase === 1).length}/{nonGivers.length})</p>
              )}
              {state.phase === 'clue2' && me?.id === clueGiver?.id && (
                <p>✍️ Write your second clue to give more hints</p>
              )}
              {state.phase === 'clue2' && me?.id !== clueGiver?.id && (
                <p>⏳ Waiting for {clueGiver?.name} to write the second clue...</p>
              )}
              {state.phase === 'guess2' && me?.id !== clueGiver?.id && (
                <p>🎲 Double click on the board to make your final guess!</p>
              )}
              {state.phase === 'guess2' && me?.id === clueGiver?.id && (
                <p>👀 Watching players make their final guesses... ({state.guesses.filter(g => g.phase === 2).length}/{nonGivers.length})</p>
              )}
              {state.phase === 'reveal' && (
                <p>🎉 Round complete! Check the scores and continue to the next turn.</p>
              )}
            </div>
          </div>
        </main>

        {/* Clue Log Panel */}
        <aside className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
          <div className="font-semibold text-lg mb-3 flex items-center gap-2">
            💬 Clue History
          </div>
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {state.clueLog.map((line, i) => (
              <div 
                key={i} 
                className="text-sm p-2 bg-gray-50 rounded-lg border-l-4 border-blue-400"
              >
                {line}
              </div>
            ))}
            {state.clueLog.length === 0 && (
              <div className="text-sm text-gray-500 text-center py-8">
                No clues yet...
              </div>
            )}
          </div>
          
          {/* Current Round Info */}
          {state.phase !== 'lobby' && (
            <div className="mt-4 pt-3 border-t border-gray-200">
              <div className="text-xs text-gray-500 space-y-1">
                <div>Current Turn: <span className="font-semibold">{clueGiver?.name || 'None'}</span></div>
                <div>Guesses Made: {state.guesses.length}</div>
                {state.secret && state.phase === 'reveal' && (
                  <div>Secret Color: <span className="font-mono">{ROW_LABELS[state.secret.r]}-{state.secret.c + 1}</span></div>
                )}
              </div>
            </div>
          )}
        </aside>
      </div>

      {/* Login Modal */}
      <AnimatePresence>
        {!me && (
          <motion.div 
            initial={{opacity:0}} 
            animate={{opacity:1}} 
            exit={{opacity:0}} 
            className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50"
          >
            <motion.div 
              initial={{scale:0.9, opacity: 0}} 
              animate={{scale:1, opacity: 1}} 
              exit={{scale:0.9, opacity: 0}} 
              className="bg-white rounded-2xl p-6 w-full max-w-md shadow-2xl"
            >
              <div className="flex items-center gap-3 mb-4">
                <LogIn size={24} className="text-blue-600"/>
                <h3 className="font-bold text-xl">Join Game Room</h3>
              </div>
              <LoginForm 
                onSubmit={join} 
                defaultRoom={roomId} 
                onRoomChange={setRoomId} 
              />
              <div className="mt-4 text-xs text-gray-500 bg-gray-50 p-3 rounded-lg">
                💡 <strong>Tip:</strong> Share the same <strong>Room ID</strong> with friends to play together. 
                Need at least 2 players to start!
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function LoginForm({ onSubmit, defaultRoom, onRoomChange }: { 
  onSubmit: (name: string, color: string) => void; 
  defaultRoom: string; 
  onRoomChange: (s: string) => void; 
}) {
  const [name, setName] = useState("");
  const [color, setColor] = useState("#e74c3c");
  
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault(); 
    if (name.trim() && defaultRoom.trim()) {
      onSubmit(name.trim(), color);
    }
  };

  const predefinedColors = [
    "#e74c3c", "#3498db", "#2ecc71", "#f39c12", 
    "#9b59b6", "#1abc9c", "#e67e22", "#34495e"
  ];
  
  return (
    <form className="space-y-4" onSubmit={handleSubmit}>
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-2">
          Room ID:
        </label>
        <input 
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-transparent" 
          value={defaultRoom} 
          onChange={(e) => onRoomChange(e.target.value)}
          placeholder="Enter room name..."
          required
        />
      </div>
      
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-2">
          Your Name:
        </label>
        <input 
          className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-transparent" 
          value={name} 
          onChange={(e) => setName(e.target.value)}
          placeholder="Enter your name..."
          required
        />
      </div>
      
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-2">
          Your Color:
        </label>
        <div className="flex gap-2 mb-2">
          {predefinedColors.map(c => (
            <button
              key={c}
              type="button"
              className={`w-8 h-8 rounded-full border-2 ${color === c ? 'border-gray-800' : 'border-gray-300'}`}
              style={{ backgroundColor: c }}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
        <input 
          type="color" 
          className="w-12 h-8 border border-gray-300 rounded cursor-pointer" 
          value={color} 
          onChange={(e) => setColor(e.target.value)} 
        />
      </div>
      
      <button 
        type="submit"
        className="w-full px-4 py-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium transition-colors"
      >
        <Play size={16} className="inline mr-2"/>
        Join Game
      </button>
    </form>
  );
}