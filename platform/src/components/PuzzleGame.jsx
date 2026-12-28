import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, Eye, Layers3, Lightbulb, Map, RotateCcw, Shuffle, Timer, UsersRound, Volume2, VolumeX, Zap } from "lucide-react";
import { getApiBaseUrl } from "../lib/api.js";
import { usePlayerAuth } from "../lib/PlayerAuthContext.jsx";
import { deviceHeaders } from "../lib/device.js";
import { playGameCue, savedSoundEnabled, saveSoundEnabled } from "../lib/gameAudio.js";
import { countries } from "../lib/africaDeck.js";
import MultiplayerRoom from "./MultiplayerRoom.jsx";
import "./PuzzleGame.css";
import "./PuzzleReference.css";

function shufflePieces(count) {
  const pieces = Array.from({ length: count }, (_, index) => index);
  for (let i = pieces.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pieces[i], pieces[j]] = [pieces[j], pieces[i]];
  }
  if (pieces.every((piece, index) => piece === index)) {
    [pieces[0], pieces[1]] = [pieces[1], pieces[0]];
  }
  return pieces;
}

function formatTime(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

// A fixed ten-column board makes counts such as 30 render as a 10×3 strip.
// Select an exact factor pair that is as close to square as possible instead,
// while preferring a gently landscape board when both orientations are equal.
// This keeps the image proportions and the physical size of each tile useful.
function puzzleGrid(pieceCount, imageRatio = 1) {
  const count = Math.max(2, Math.floor(pieceCount));
  const targetRatio = Number.isFinite(imageRatio) && imageRatio > 0 ? imageRatio : 1;
  let best = { columns: count, rows: 1, score: Math.abs(Math.log(count / targetRatio)) };

  for (let rows = 1; rows <= Math.sqrt(count); rows += 1) {
    if (count % rows !== 0) continue;
    const columns = count / rows;
    const score = Math.abs(Math.log((columns / rows) / targetRatio));
    if (score < best.score || (score === best.score && columns > best.columns)) {
      best = { columns, rows, score };
    }
  }

  return { columns: best.columns, rows: best.rows };
}

const islandCountries = new Set(["Cabo Verde", "Comoros", "Madagascar", "Mauritius", "Sao Tome and Principe", "Seychelles"]);
const discoveryRegions = ["All", "North", "West", "Central", "East", "South", "Island Countries"];
function igitiRegion(country) { return islandCountries.has(country.country) ? "Island Countries" : country.region === "Southern" ? "South" : country.region; }

export default function PuzzleGame({ game, onBack, startTogether = false }) {
  const { user } = usePlayerAuth();
  const apiBase = getApiBaseUrl();
  const cloudEligible = Boolean(user && apiBase && game.gameId && game.puzzleSlug);
  const pieceCount = Math.max(2, Number(game.pieces) || 60);
  const [imageRatio, setImageRatio] = useState(1);
  useEffect(() => {
    if (!game.image) return undefined;
    let active = true;
    const image = new Image();
    image.onload = () => {
      if (active && image.naturalWidth && image.naturalHeight) {
        setImageRatio(image.naturalWidth / image.naturalHeight);
      }
    };
    image.src = game.image;
    return () => { active = false; image.onload = null; };
  }, [game.image]);
  const { columns, rows } = useMemo(() => puzzleGrid(pieceCount, imageRatio), [pieceCount, imageRatio]);
  const saveKey = `igiti-puzzle-progress:${game.slug || game.id || game.title}:${pieceCount}`;
  const [initialProgress] = useState(() => {
    try {
      const raw = window.localStorage.getItem(saveKey);
      if (!raw) return null;
      const saved = JSON.parse(raw);
      if (
        Array.isArray(saved.pieces) &&
        saved.pieces.length === pieceCount &&
        saved.pieces.every((piece) => Number.isInteger(piece) && piece >= 0 && piece < pieceCount) &&
        new Set(saved.pieces).size === pieceCount
      ) return saved;
    } catch {
      // Storage may be unavailable or contain invalid data; start a fresh puzzle.
    }
    return null;
  });
  const [pieces, setPieces] = useState(() => initialProgress?.pieces || shufflePieces(pieceCount));
  const [selected, setSelected] = useState(null);
  const [moves, setMoves] = useState(() => Number.isFinite(initialProgress?.moves) ? initialProgress.moves : 0);
  const [seconds, setSeconds] = useState(() => Number.isFinite(initialProgress?.seconds) ? initialProgress.seconds : 0);
  const [timeLimit, setTimeLimit] = useState(() => Number.isFinite(initialProgress?.timeLimit) ? initialProgress.timeLimit : 0);
  const [soundEnabled, setSoundEnabled] = useState(savedSoundEnabled);
  const [hintsUsed, setHintsUsed] = useState(() => Number.isFinite(initialProgress?.hintsUsed) ? initialProgress.hintsUsed : 0);
  // The full picture is a learning aid, so it starts visible rather than
  // requiring a player to discover a hidden control.
  const [showReference, setShowReference] = useState(true);
  const [customMinutes, setCustomMinutes] = useState(15);
  const [mapLayer, setMapLayer] = useState("regions");
  const [mapRegion, setMapRegion] = useState("All");
  const [showTeamPlay, setShowTeamPlay] = useState(startTogether);
  const [showFunFact, setShowFunFact] = useState(false);
  // A swap can correctly place both tiles. Keep every unlocked fact in order
  // so "Keep playing" reveals the second one instead of losing it.
  const [funFactQueue, setFunFactQueue] = useState([]);
  const [dragging, setDragging] = useState(null);
  const [cloudReady, setCloudReady] = useState(!cloudEligible);
  const [cloudStatus, setCloudStatus] = useState("local");
  const [cloudSaveTick, setCloudSaveTick] = useState(0);
  const solvedCount = pieces.reduce((count, piece, slot) => count + (piece === slot ? 1 : 0), 0);
  const complete = solvedCount === pieceCount;
  const timeExpired = Boolean(timeLimit && seconds >= timeLimit && !complete);
  const displaySeconds = timeLimit ? Math.max(0, timeLimit - seconds) : seconds;
  const hintLimit = Math.max(1, Math.floor(pieceCount * 0.1));
  const progress = Math.round((solvedCount / pieceCount) * 100);
  const elapsedStartedAtRef = useRef(Date.now() - seconds * 1000);
  const latestProgressRef = useRef({ pieces, moves, seconds, hintsUsed, timeLimit, complete: false });
  const perPieceFacts = useMemo(() => Array.isArray(game.funFacts) ? game.funFacts.filter(Boolean) : [], [game.funFacts]);
  const activeFunFact = funFactQueue[0] || null;
  const boardStyle = useMemo(() => ({
    "--puzzle-columns": columns,
    "--puzzle-rows": rows,
    "--puzzle-image": `url("${game.image}")`,
    "--puzzle-background-size": `${columns * 100}% ${rows * 100}%`,
  }), [columns, rows, game.image]);

  useEffect(() => {
    try {
      window.localStorage.setItem(saveKey, JSON.stringify({ pieces, moves, seconds, hintsUsed, timeLimit }));
    } catch {
      // The puzzle remains playable if browser storage is disabled or full.
    }
  }, [saveKey, pieces, moves, seconds, hintsUsed, timeLimit]);

  useEffect(() => {
    latestProgressRef.current = { pieces, moves, seconds, hintsUsed, timeLimit, complete };
  }, [pieces, moves, seconds, hintsUsed, timeLimit, complete]);

  useEffect(() => {
    let cancelled = false;
    if (!cloudEligible || !user) {
      setCloudReady(true);
      setCloudStatus("local");
      return undefined;
    }
    setCloudReady(false);
    setCloudStatus("syncing");
    async function restoreCloudProgress() {
      try {
        const token = await user.getIdToken();
        const response = await fetch(`${apiBase}/v1/me/progress`, {
          headers: { Accept: "application/json", Authorization: `Bearer ${token}`, ...deviceHeaders() },
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || "Cloud progress could not be loaded.");
        if (cancelled) return;
        const saved = (payload.data || []).find((item) => item.puzzleId === game.id);
        const state = saved?.state;
        const validPieces = Array.isArray(state?.pieces) &&
          state.pieces.length === pieceCount &&
          state.pieces.every((piece) => Number.isInteger(piece) && piece >= 0 && piece < pieceCount) &&
          new Set(state.pieces).size === pieceCount;
        if (saved && validPieces && !initialProgress) {
          setPieces(state.pieces);
          setMoves(Number.isFinite(state.moves) ? state.moves : 0);
          const restoredSeconds = Number.isFinite(saved.elapsedSeconds) ? saved.elapsedSeconds : (Number.isFinite(state.seconds) ? state.seconds : 0);
          elapsedStartedAtRef.current = Date.now() - restoredSeconds * 1000;
          setSeconds(restoredSeconds);
          setHintsUsed(Number.isFinite(state.hintsUsed) ? state.hintsUsed : 0);
          setTimeLimit(Number.isFinite(state.timeLimit) ? state.timeLimit : 0);
        }
        setCloudStatus("saved");
      } catch {
        if (!cancelled) setCloudStatus("offline");
      } finally {
        if (!cancelled) setCloudReady(true);
      }
    }
    restoreCloudProgress();
    return () => { cancelled = true; };
  }, [cloudEligible, user, apiBase, game.id, pieceCount, initialProgress]);

  useEffect(() => {
    if (!cloudEligible || !cloudReady || !user) return undefined;
    const interval = window.setInterval(() => setCloudSaveTick((current) => current + 1), 15_000);
    return () => window.clearInterval(interval);
  }, [cloudEligible, cloudReady, user]);

  useEffect(() => {
    if (!cloudEligible || !cloudReady || !user) return undefined;
    const timeout = window.setTimeout(async () => {
      try {
        const snapshot = latestProgressRef.current;
        setCloudStatus("syncing");
        const token = await user.getIdToken();
        const response = await fetch(`${apiBase}/v1/me/progress/${game.id}`, {
          method: "PUT",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            ...deviceHeaders(),
          },
          body: JSON.stringify({
            state: { pieces: snapshot.pieces, moves: snapshot.moves, seconds: snapshot.seconds, hintsUsed: snapshot.hintsUsed, timeLimit: snapshot.timeLimit },
            elapsedSeconds: snapshot.seconds,
            completed: snapshot.complete,
          }),
        });
        if (!response.ok) throw new Error("Cloud progress could not be saved.");
        setCloudStatus("saved");
      } catch {
        setCloudStatus("offline");
      }
    }, 900);
    return () => window.clearTimeout(timeout);
  }, [cloudEligible, cloudReady, user, apiBase, game.id, pieces, moves, hintsUsed, timeLimit, complete, cloudSaveTick]);

  useEffect(() => {
    if (complete || timeExpired) return undefined;
    const tick = () => setSeconds(Math.floor((Date.now() - elapsedStartedAtRef.current) / 1000));
    tick();
    const interval = window.setInterval(tick, 500);
    return () => window.clearInterval(interval);
  }, [complete, timeExpired]);

  useEffect(() => {
    if (timeLimit && displaySeconds <= 10 && displaySeconds > 0 && !complete) playGameCue("tick", soundEnabled);
  }, [displaySeconds, timeLimit, complete, soundEnabled]);

  useEffect(() => {
    if (complete) { playGameCue("win", soundEnabled); if (game.funFact) setShowFunFact(true); }
  }, [complete, game.funFact, soundEnabled]);

  function resetPuzzle(nextTimeLimit = timeLimit) {
    try {
      window.localStorage.removeItem(saveKey);
    } catch {
      // Reset should still work if browser storage is unavailable.
    }
    setPieces(shufflePieces(pieceCount));
    setSelected(null);
    setDragging(null);
    setMoves(0);
    elapsedStartedAtRef.current = Date.now();
    setSeconds(0);
    setTimeLimit(nextTimeLimit);
    setHintsUsed(0);
    setShowReference(true);
    setShowFunFact(false);
    setFunFactQueue([]);
  }

  function swapPieces(fromSlot, toSlot) {
    if (timeExpired || fromSlot === toSlot || fromSlot == null || toSlot == null) return;
    playGameCue("swap", soundEnabled);
    const next = [...pieces];
    [next[fromSlot], next[toSlot]] = [next[toSlot], next[fromSlot]];
    // Only the two pieces the player just swapped can unlock facts. This also
    // means a correct hint, restored save, or existing correct tile cannot do so.
    const newlyCorrectSlots = [fromSlot, toSlot].filter((slot) => next[slot] === slot && pieces[slot] !== slot);
    if (newlyCorrectSlots.length && perPieceFacts.length) {
      playGameCue("correct", soundEnabled);
      setFunFactQueue((queue) => [...queue, ...newlyCorrectSlots.map((slot) => perPieceFacts[slot % perPieceFacts.length])]);
    }
    setPieces(next);
    setMoves((current) => current + 1);
    setSelected(null);
    setDragging(null);
  }

  function choosePiece(slot) {
    if (selected === null) {
      setSelected(slot);
      return;
    }
    if (selected === slot) {
      setSelected(null);
      return;
    }
    swapPieces(selected, slot);
  }

  function useHint() {
    if (complete || timeExpired || hintsUsed >= hintLimit) return;
    playGameCue("hint", soundEnabled);
    setPieces((current) => {
      const targetSlot = current.findIndex((piece, slot) => piece !== slot);
      if (targetSlot < 0) return current;
      const sourceSlot = current.indexOf(targetSlot);
      const next = [...current];
      [next[targetSlot], next[sourceSlot]] = [next[sourceSlot], next[targetSlot]];
      return next;
    });
    setHintsUsed((current) => current + 1);
    setMoves((current) => current + 1);
    setSelected(null);
    setDragging(null);
  }

  return (
    <section className="puzzle-game" aria-label={`Play ${game.title}`}>
      <div className="puzzle-game-top">
        <button className="puzzle-back" onClick={onBack}><ArrowLeft size={16} /> Back to details</button>
        <span className="puzzle-live-label"><span /> {cloudEligible ? "ACCOUNT SYNC ENABLED" : "PLAYABLE PUZZLE"}</span>
      </div>
      <div className="puzzle-heading">
        <div>
          <span className="eyebrow">{`IGITI PLAY · ${pieceCount} PIECES`}</span>
          <h2>{game.title}</h2>
          <p>Choose one piece, then choose another to swap them. You can also drag pieces on desktop.</p>
        </div>
        <div className="puzzle-heading-actions"><button className="puzzle-secondary" onClick={useHint} disabled={complete || timeExpired || hintsUsed >= hintLimit}><Lightbulb size={15} /> Hint {hintsUsed}/{hintLimit}</button><button className="puzzle-secondary" onClick={() => { const next = !soundEnabled; setSoundEnabled(next); saveSoundEnabled(next); }}>{soundEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}{soundEnabled ? "Sound on" : "Sound off"}</button><button className="puzzle-reset" onClick={() => resetPuzzle()}><RotateCcw size={15} /> Restart</button></div>
      </div>
      <div className="puzzle-mode-picker" aria-label="Puzzle mode"><span><Zap size={14} /> Play mode</span><button className={!timeLimit ? "active" : ""} onClick={() => resetPuzzle(0)}>Relaxed</button><button className={timeLimit === 300 ? "active" : ""} onClick={() => resetPuzzle(300)}>Time attack · 5 min</button><button className={timeLimit === 600 ? "active" : ""} onClick={() => resetPuzzle(600)}>Time attack · 10 min</button><label className="puzzle-custom-time">Custom <input type="number" min="1" max="180" value={customMinutes} onChange={(event) => setCustomMinutes(Math.max(1, Math.min(180, Number(event.target.value) || 1)))} aria-label="Custom time attack minutes" /> min</label><button onClick={() => resetPuzzle(customMinutes * 60)}>Start custom attack</button></div>
      <div className="puzzle-stats">
        <div><span><Timer size={15} /> {timeLimit ? "TIME LEFT" : "TIME"}</span><strong>{formatTime(displaySeconds)}</strong></div>
        <div><span><Shuffle size={15} /> MOVES</span><strong>{moves}</strong></div>
        <div><span>PIECES PLACED</span><strong>{solvedCount} / {pieceCount}</strong></div>
      </div>
      <div className="puzzle-progress" aria-label={`${progress}% complete`}><span style={{ width: `${progress}%` }} /></div>
      <div className={`puzzle-board-stage ${showReference ? "guide-visible" : "guide-hidden"}`}>
        {showReference && <figure className="puzzle-side-reference puzzle-side-reference-left"><img src={game.image} alt={`Reference image for ${game.title}`} /><figcaption>Picture guide</figcaption></figure>}
        <div className="puzzle-board-wrap">
          <div className={`puzzle-board ${complete ? "is-complete" : ""} ${timeExpired ? "is-expired" : ""}`} style={boardStyle}>
          {pieces.map((piece, slot) => {
            const x = piece % columns;
            const y = Math.floor(piece / columns);
            const isCorrect = piece === slot;
            const isSelected = selected === slot;
            const style = {
              backgroundPosition: `${columns === 1 ? 0 : (x / (columns - 1)) * 100}% ${rows === 1 ? 0 : (y / (rows - 1)) * 100}%`,
              backgroundSize: `${columns * 100}% ${rows * 100}%`,
            };
            return (
              <button
                key={slot}
                className={`puzzle-tile ${isCorrect ? "is-correct" : ""} ${isSelected ? "is-selected" : ""} ${dragging === slot ? "is-dragging" : ""}`}
                style={style}
                aria-label={`Piece ${piece + 1}, position ${slot + 1}${isCorrect ? ", correct" : ""}`}
                aria-pressed={isSelected}
                onClick={() => choosePiece(slot)}
                draggable={!complete && !timeExpired}
                onDragStart={(event) => {
                  setDragging(slot);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", String(slot));
                }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  const from = Number(event.dataTransfer.getData("text/plain"));
                  if (Number.isInteger(from)) swapPieces(from, slot);
                }}
                onDragEnd={() => setDragging(null)}
              >
                {isCorrect && <span className="tile-check"><CheckCircle2 size={12} /></span>}
              </button>
            );
          })}
          </div>
        </div>
        {showReference && <figure className="puzzle-side-reference puzzle-side-reference-right"><img src={game.image} alt="" /><figcaption>Picture guide</figcaption></figure>}
      </div>
      <div className="puzzle-actions">
        <button className="puzzle-secondary" onClick={() => setShowReference((shown) => !shown)}><Eye size={16} /> {showReference ? "Hide picture guide" : "Show picture guide"}</button>
        <span>{selected === null ? "Use the visible picture guide, then select a piece to begin swapping." : "Now select the piece you want to swap with."}</span>
      </div>
      {showReference && <><figure className="puzzle-large-reference"><img src={game.image} alt={`Large reference image for ${game.title}`} /><figcaption><strong>Full picture guide</strong><span>Use this larger view to study the detail before placing your next piece.</span></figcaption></figure><p className="puzzle-reference-note">Picture guides stay beside and below the board while you build. Hide them for a harder challenge—the board will expand to use the full space.</p></>}
      <section className="puzzle-map-explorer" aria-label="Interactive Africa map layers"><div><span className="eyebrow"><Map size={14} /> DISCOVERY LAYERS</span><h3>Explore the places behind the picture</h3><p>Switch between Igiti regions and capital cities, then narrow the board to the area you want to discover.</p></div><div className="puzzle-map-controls"><div>{[["regions", "Regions"], ["capitals", "Capitals"]].map(([layer, label]) => <button key={layer} className={mapLayer === layer ? "active" : ""} onClick={() => setMapLayer(layer)}><Layers3 size={13} /> {label}</button>)}</div><div>{discoveryRegions.map((region) => <button key={region} className={mapRegion === region ? "active" : ""} onClick={() => setMapRegion(region)}>{region}</button>)}</div></div><div className="puzzle-map-countries">{countries.filter((country) => mapRegion === "All" || igitiRegion(country) === mapRegion).map((country) => <article key={country.country}><strong>{mapLayer === "capitals" ? country.capital : country.country}</strong><span>{mapLayer === "capitals" ? country.country : igitiRegion(country)}</span></article>)}</div></section>
      <section className="puzzle-team-entry" aria-label="Team play">
        <div><span className="eyebrow"><UsersRound size={14} /> TEAM PLAY</span><h3>Want to play together?</h3><p>Host or join a private challenge with a six-character room code—great for friends and classrooms.</p></div>
        <button className="button button-outline" onClick={() => setShowTeamPlay((showing) => !showing)}>{showTeamPlay ? "Hide team room" : "Play together"}</button>
      </section>
      {showTeamPlay && <MultiplayerRoom mode={{ id: "puzzle", title: "Puzzle challenge" }} locked={false} />}
      {timeExpired && <div className="puzzle-time-expired" role="status"><Timer size={23} /><div><strong>Time attack complete.</strong><p>You placed {solvedCount} of {pieceCount} pieces. Try again to beat the clock.</p></div><button onClick={() => resetPuzzle(timeLimit)}>Try again</button></div>}
      {complete && <div className="puzzle-complete" role="status"><CheckCircle2 size={25} /><div><strong>Beautifully done!</strong><p>You completed the picture in {formatTime(seconds)} with {moves} moves.</p></div><button onClick={resetPuzzle}>Play again</button></div>}
      {(activeFunFact || showFunFact) && <div className="puzzle-fact-overlay" role="presentation"><section className="puzzle-fact-popup" role="dialog" aria-modal="true" aria-labelledby="puzzle-fact-title"><Lightbulb size={24} /><span className="eyebrow">{activeFunFact ? (funFactQueue.length > 1 ? `CORRECT PIECE · ${funFactQueue.length} FACTS READY` : "CORRECT PIECE · FACT UNLOCKED") : "PUZZLE COMPLETE · FACT UNLOCKED"}</span><h3 id="puzzle-fact-title">Did you know?</h3><p>{activeFunFact || game.funFact}</p><button className="button button-primary" onClick={() => { if (activeFunFact) setFunFactQueue((queue) => queue.slice(1)); setShowFunFact(false); }}>Keep playing</button></section></div>}
      <p className="puzzle-footnote">{cloudEligible ? (cloudStatus === "syncing" ? "Syncing your arrangement to your account…" : cloudStatus === "saved" ? "Your arrangement, moves and timer are syncing to your account, so you can return on another device." : "Cloud sync is temporarily unavailable. Your progress is still saved on this browser.") : user ? "This preview puzzle saves on this browser. Sign-in and cloud saves will be available for published puzzles." : "Progress saves automatically on this browser, including your arrangement, moves, and timer. Sign in to use account-based saves on published puzzles."}</p>
    </section>
  );
}
