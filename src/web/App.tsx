import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowDown, ChevronDown, CircleCheck, Loader2, Plus, Search, Settings, X } from "lucide-react";
import { cn } from "cn";
import { haptic } from "./haptics";
import { isUndelivered, lastSaid } from "./fold";
import { laterFrom, type Question } from "./cards";
import { useConfirmNotice, useConfirms } from "./confirms";
import { useOlderPosts, withOlder } from "./feed";
import { type BoardCopy, copyBoard, keepsHistory, slidePages, useSwipeBack } from "./back";
import { alertText, type AlertText } from "../shared/alert";
import { kindOf, type PostKind } from "../shared/kinds";
import type { ProjectLogo } from "../shared/logos";
import type { LinkPreview } from "../shared/previews";
import { MAX_SEARCH, searchWords } from "../shared/search";
import { isTask, lastWord, STILL_NEEDED } from "../shared/tasks";
import { askToSignIn, checkSignedIn } from "./access";
import { errorText } from "./api";
import type { Outgoing } from "./drafts";
import { APP_EVENT, askApp, inApp, tellApp } from "./native";
import { addNotice, say, seeLost } from "./notices";
import { PreviewsContext, useHeldPreviews } from "./previews";
import { savedAs, toggleSaved } from "./saved";
import { type Tab, tabTap, TABS } from "./tabs";
import { isTaskAction, lastFromAgents, newTasks, taskList } from "./taskList";
import { readTheme } from "./theme";
import { ago, formatCount, isActiveT3Status, isFailedT3Status, readStored, writeStored } from "./utils";
import type { BoardState, NeedsYouItem, Post, Reply, T3Project } from "../shared/types";
import { ComposerModal, type ComposerMode } from "./components/ComposerModal";
import { ConfirmBrowser } from "./components/ConfirmBrowser";
import { AlertsOffer } from "./components/AlertsOffer";
import { DemoLine, useMadeUpLinks } from "./components/Demo";
import { Logo } from "./components/Logo";
import { lightFor } from "../shared/mark";
import { showInTab } from "./tabIcon";
import { FeedEnd } from "./components/FeedEnd";
import { FeedMenu, type Pulse } from "./components/FeedMenu";
import { HeaderLine } from "./components/HeaderLine";
import { HeldPreviews } from "./components/HeldPreviews";
import { ProjectIconsContext, ProjectLogosContext } from "./components/Icons";
import { NeedsYou, type CardsHandle } from "./components/NeedsYou";
import { BoardMotion, pageBottom, showStackStart } from "./components/BoardMotion";
import { NowSection, agentMotionId, threadMotionId } from "./components/NowSection";
import { avatarClass, avatarColumn, postGrid } from "./components/Post";
import { BEHIND_PAGE, WaitingContext, closePost } from "./components/PostPage";
import { SettingsPage, type TestHint } from "./components/SettingsPage";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { StreamSection } from "./components/StreamSection";
import { Tasks } from "./components/Tasks";
import { UndeliveredAnswers } from "./components/UndeliveredAnswers";
import { TabBar } from "./components/TabBar";
import { LostAnswers, WaitingAnswers } from "./components/WaitingAnswers";
import { Button } from "./components/ui/button";
import { Kbd } from "./components/ui/kbd";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "./components/ui/empty";
import {
  appAlerts,
  disablePush,
  enablePush,
  needsInstall,
  pushSupported,
  useSignUp,
  setShowsQuestion,
  showsQuestion,
  testPush,
} from "./push";
import {
  useBoardHotkeys,
  useBoardPage,
  useDrafts,
  useKeyboardInset,
  useOldestFirst,
  usePullToRefresh,
  useSingleTaps,
  useStableOrder,
  useUndoableActions,
} from "./hooks";
import { createStateCachePersister, readCachedState, readHeardAt, saveHeardAt } from "./stateCache";
import { swapIfJustOpened, updateChecker } from "./updates";

declare const __BOARD_BUILD__: string;
const BUILD = typeof __BOARD_BUILD__ === "string" ? __BOARD_BUILD__ : "dev";
/** How long the hub has to answer before the page says it can't be reached. */
const ANSWER_WAIT_MS = 10_000;
/** When the demo said that it is full, asking again so soon only makes it fuller. */
const CLOSED_WAIT_MS = 5 * 60_000;
/** How long there has to be no connection before the logo says so. The words next to it wait as long. */
const LOST_AFTER_MS = 500;

const NO_ITEMS: NeedsYouItem[] = [];
/** When the last task you have seen from an agent was added, on this device. */
const TASKS_SEEN = "bodo:tasks-seen";
const jumpClass =
  "relative cursor-pointer rounded-sm transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-2.5";

const rowFor = (motionId: string) =>
  document.querySelector<HTMLElement>(`[data-motion="${CSS.escape(motionId)}"]`);

export function App() {
  const initialCachedState = useMemo(() => readCachedState(), []);
  const stateCacheRef = useRef<ReturnType<typeof createStateCachePersister> | null>(null);
  if (!stateCacheRef.current) {
    stateCacheRef.current = createStateCachePersister({ initialState: initialCachedState });
  }
  const [state, setState] = useState<BoardState | null>(initialCachedState);
  const [connected, setConnected] = useState(false);
  /** Whether what shows came from the hub since the app opened, not from what was saved. */
  const [heard, setHeard] = useState(false);
  const heardAt = useRef(useMemo(readHeardAt, []));
  const [loadFailed, setLoadFailed] = useState(false);
  /** Why the demo takes nobody right now, in its words. */
  const [closed, setClosed] = useState<string | null>(null);
  const isClosed = useRef(false);
  isClosed.current = closed !== null;
  const isDemo = useRef(false);
  isDemo.current = state?.demo === true;
  const [scrolled, setScrolled] = useState(false);
  const [activeRepo, setRepo] = useState<string | null>(null);
  const [kind, setKind] = useState<PostKind | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerMode, setComposerMode] = useState<ComposerMode | undefined>(undefined);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [showRunning, setShowRunning] = useState(false);
  const { page, path, open: openPage, openInside, up, close: closePage, scrollUnder } = useBoardPage();
  /** Whether a page inside Settings shows. */
  const inside = path.length > 0;
  /** The task whose details show. */
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, []);
  // What a swipe back uncovers
  const boardCopy = useRef<BoardCopy | null>(null);
  const keepBoard = () => {
    if (!page && !searchOpen && !searchQuery && !keepsHistory()) boardCopy.current = copyBoard();
  };
  const startSearch = () => {
    keepBoard();
    if (page) {
      flushSync(closePage);
      toTop(false);
    }
    openSearch();
  };
  const clearSearch = useCallback(() => {
    setSearchQuery("");
    setSearchOpen(false);
  }, []);
  const [alertsHint, setAlertsHint] = useState("");
  const [testHint, setTestHint] = useState<TestHint | null>(null);
  useEffect(() => {
    setAlertsHint("");
    setTestHint(null);
  }, [page, path]);
  useMadeUpLinks(state?.demo === true);
  const [, setTick] = useState(0);
  const reconnectRef = useRef<(() => void) | null>(null);
  const olderRef = useRef<((changed: string) => void) | null>(null);
  const [pendingCompose, setPendingCompose] = useState<ComposerMode | null>(() => {
    const raw = new URLSearchParams(location.search).get("compose");
    return raw === "t3" || raw === "note" ? raw : null;
  });

  useKeyboardInset();
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem("bodo:alerts") === "1";
    } catch {
      return false;
    }
  });

  // This device gets alerts from the server, so the page must not repeat them
  const [pushOn, setPushOn] = useState(false);
  const [alertsThrough, setAlertsThrough] = useState<string | null>(null);
  const [alertsAsk, setAlertsAsk] = useState(false);
  const [questionInAlerts, setQuestionInAlerts] = useState(showsQuestion);
  const pageAlerts = useRef(false);
  pageAlerts.current = alertsEnabled && !pushOn;
  // The question a tapped alert asked to open
  const [pendingItem, setPendingItem] = useState<string | null>(() =>
    new URLSearchParams(location.search).get("item")
  );
  // Reloading would lose it
  const openedFor = useRef(pendingItem ?? pendingCompose);

  const takeState = useCallback((next: BoardState) => {
    setState(next);
    stateCacheRef.current?.update(next);
    setHeard(true);
    heardAt.current = Date.now();
    setLoadFailed(false);
    setClosed(null);
  }, []);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/state", { cache: "no-store", signal: AbortSignal.timeout(ANSWER_WAIT_MS) });
      if (res.status === 401 && !inApp()) askToSignIn();
      if (!res.ok) {
        const said = (await res.json().catch(() => null)) as { error?: string; closed?: boolean } | null;
        setClosed(said?.closed ? (said.error ?? null) : null);
        throw new Error(`HTTP ${res.status}`);
      }
      takeState((await res.json()) as BoardState);
      return true;
    } catch {
      setLoadFailed(true);
      return false;
    }
  }, [takeState]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // A newer release is saved behind the page, and opens with the next reload
  const checkForUpdate = useMemo(
    () =>
      updateChecker(BUILD, (version) => {
        if (!openedFor.current && swapIfJustOpened(version)) return;
        addNotice({ kind: "update", text: "Update ready", action: { label: "Reload", run: () => location.reload() } });
      }),
    []
  );
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") checkForUpdate();
    };
    checkForUpdate();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [checkForUpdate]);
  // Board restarts to change its version
  useEffect(() => {
    if (connected) checkForUpdate();
  }, [connected, checkForUpdate]);

  useEffect(() => {
    let es: EventSource | null = null;
    let live = false;
    let lastRefreshAt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const refresh = () => {
      const now = Date.now();
      if (now - lastRefreshAt < 1500) return;
      lastRefreshAt = now;
      // It can look connected long after the other end went to sleep
      void fetchState().then((ok) => ok || (live && connect()));
    };

    const setLive = (on: boolean) => {
      if (live && !on) heardAt.current = Date.now();
      live = on;
      setConnected(on);
      clearTimeout(retry);
      // Board may take the call and never answer, or turn it down, and neither is tried again by itself
      if (!on) retry = setTimeout(connect, isClosed.current ? CLOSED_WAIT_MS : ANSWER_WAIT_MS);
    };

    const connect = () => {
      es?.close();
      setLive(false);
      const next = new EventSource("/api/events");
      es = next;
      next.onopen = () => {
        setLive(true);
        setLoadFailed(false);
      };
      next.onerror = () => {
        setLive(false);
        void checkSignedIn();
        // The demo says why
        if (isDemo.current) refresh();
      };

      next.addEventListener("state", (ev) => {
        try {
          takeState(JSON.parse((ev as MessageEvent).data) as BoardState);
          setLive(true);
        } catch {
          // Ignore
        }
      });

      // The state leaves out older posts, so those further down the feed have to be told
      next.addEventListener("reply", (ev) => olderRef.current?.(JSON.parse((ev as MessageEvent).data).postId));
      next.addEventListener("resolved", (ev) => olderRef.current?.(JSON.parse((ev as MessageEvent).data).id));

      next.addEventListener("needs_you", (ev) => {
        try {
          const item = JSON.parse((ev as MessageEvent).data) as NeedsYouItem;
          if (
            pageAlerts.current &&
            typeof Notification !== "undefined" &&
            Notification.permission === "granted"
          ) {
            const { title, body } = alertText(item, showsQuestion());
            new Notification(title, { body, tag: item.id });
          }
        } catch {
          // Ignore
        }
      });
      next.addEventListener("quiet_over", (ev) => {
        try {
          const { title, body } = JSON.parse((ev as MessageEvent).data) as AlertText;
          if (pageAlerts.current && typeof Notification !== "undefined" && Notification.permission === "granted") {
            new Notification(title, { body, tag: ev.type });
          }
        } catch {
          // Ignore
        }
      });
    };

    reconnectRef.current = connect;

    const keepHeardAt = () => {
      if (live) heardAt.current = Date.now();
      if (heardAt.current) saveHeardAt(heardAt.current);
    };

    const onResume = () => {
      if (document.visibilityState === "hidden") {
        stateCacheRef.current?.flush();
        keepHeardAt();
        return;
      }
      refresh();
      if (!es || es.readyState === EventSource.CLOSED) connect();
    };
    const onPageHide = () => {
      stateCacheRef.current?.flush({ force: true });
      keepHeardAt();
    };

    refresh();
    connect();
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      reconnectRef.current = null;
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
      window.removeEventListener("pagehide", onPageHide);
      clearTimeout(retry);
      es?.close();
    };
  }, [fetchState, takeState]);

  const handlePullRefresh = useCallback(async () => {
    await fetchState();
    reconnectRef.current?.();
  }, [fetchState]);

  const ptr = usePullToRefresh(
    handlePullRefresh,
    !composerOpen && !shortcutsOpen
  );

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  useSignUp(alertsEnabled, () => setPushOn(true));

  useEffect(() => {
    if (!pushSupported() || inApp()) return;
    const onMessage = (ev: MessageEvent) => {
      if (ev.data?.type !== "open-item") return;
      setPendingItem(String(ev.data.item));
      // The connection may have slept in the background
      void fetchState();
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [fetchState]);

  useEffect(() => {
    if (!pendingItem) return;
    if (location.search) history.replaceState(null, "", location.pathname);
    // A saved board may not have it yet. A live one that doesn't had it answered already
    if (!heard) return;
    const id = setTimeout(() => setPendingItem(null), 10_000);
    return () => clearTimeout(id);
  }, [pendingItem, heard]);

  const cardsRef = useRef<CardsHandle>(null);
  const singleTaps = useSingleTaps();
  const { acting: hidden, defer, send, undo, takeBack, sendNow, waiting, undoWaiting, adopt } = useUndoableActions(
    () => void fetchState(),
    (id, byKey) => {
      if (isTaskAction(id)) return;
      // The answer before it may be right under the finger now, with an Undo of its own
      singleTaps();
      cardsRef.current?.undone(id.replace(/^later:/, ""), byKey);
    },
    connected
  );

  const lookAtAlerts = useCallback(async () => {
    try {
      const { on, through, asks } = await appAlerts();
      setAlertsEnabled(on);
      setPushOn(on);
      setAlertsThrough(through ?? null);
      setAlertsAsk(asks === true);
    } catch {}
  }, []);

  // In the iPhone app, which has the notifications and knows what was tapped or answered there
  useEffect(() => {
    if (!inApp()) return;
    tellApp("theme", { theme: readTheme() });
    void lookAtAlerts();
    const take = async () => {
      const { item, answers, alerts } = await askApp<{ item?: string; answers: Outgoing[]; alerts?: boolean }>("take");
      if (alerts) {
        // They were allowed in the iPhone's Settings
        setAlertsHint("");
        void lookAtAlerts();
      }
      if (answers.length > 0) {
        adopt(answers);
        tellApp("took", { keys: answers.map((a) => a.key) });
      }
      if (!item) return;
      setPendingItem(item);
      void fetchState();
    };
    const onApp = () => void take().catch(() => {});
    onApp();
    window.addEventListener(APP_EVENT, onApp);
    return () => window.removeEventListener(APP_EVENT, onApp);
  }, [adopt, fetchState, lookAtAlerts]);

  const openComposer = useCallback((mode?: ComposerMode) => {
    setComposerMode(mode);
    setComposerOpen(true);
  }, []);

  useEffect(() => {
    if (!pendingCompose || !state) return;
    openComposer(pendingCompose);
    setPendingCompose(null);
    if (location.search) history.replaceState(null, "", location.pathname);
  }, [pendingCompose, state, openComposer]);

  useBoardHotkeys({
    enabled: Boolean(state) && !composerOpen && !shortcutsOpen,
    onCompose: () => openComposer(),
    onSearch: startSearch,
    onTasks: () => tabRef.current("tasks"),
    onUndo: () => undo(),
    onHelp: () => setShortcutsOpen(true),
    onLeave: inside ? up : undefined,
  });

  async function toggleAlerts() {
    setAlertsHint("");
    setTestHint(null);
    if (alertsEnabled) {
      setAlertsEnabled(false);
      try {
        localStorage.setItem("bodo:alerts", "0");
      } catch {}
      setPushOn(false);
      if (pushSupported()) disablePush().catch(() => {});
      return;
    }
    if (inApp()) {
      try {
        await enablePush();
        setAlertsEnabled(true);
        setPushOn(true);
        setAlertsAsk(false);
      } catch (err) {
        setAlertsHint(errorText(err));
        void lookAtAlerts();
      }
      return;
    }
    if (needsInstall()) {
      setAlertsHint("On iPhone, add Board to your Home Screen first, then turn this on there.");
      return;
    }
    if (typeof Notification === "undefined") {
      setAlertsHint("Notifications need Board to be opened with https.");
      return;
    }
    if (Notification.permission === "denied") {
      setAlertsHint("Notifications are blocked in browser settings.");
      return;
    }
    if (Notification.permission === "default") {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setAlertsHint("Permission was not granted.");
        return;
      }
    }
    setAlertsEnabled(true);
    try {
      localStorage.setItem("bodo:alerts", "1");
    } catch {}
    if (!pushSupported()) return;
    try {
      await enablePush();
      setPushOn(true);
    } catch {
      setAlertsHint("On while Board is open. This browser couldn't set them up for when it's closed.");
    }
  }

  async function answerOffer(yes: boolean) {
    if (!yes) {
      setAlertsAsk(false);
      return disablePush().catch(() => {});
    }
    try {
      await enablePush();
      say("Notifications are on.");
    } catch (err) {
      say(errorText(err), true);
    }
    await lookAtAlerts();
  }

  async function toggleQuestion(on: boolean) {
    const set = (next: boolean) => {
      setQuestionInAlerts(next);
      setShowsQuestion(next);
    };
    set(on);
    if (!pushOn) return;
    try {
      await enablePush();
    } catch (err) {
      set(!on);
      say(`That didn't change. ${errorText(err)}`, true);
    }
  }

  async function sendTestAlert() {
    setTestHint({ text: "Sending…" });
    try {
      await testPush();
      setTestHint({ text: "Sent. It should arrive in a few seconds." });
    } catch (err) {
      setTestHint({ text: errorText(err), failed: true });
    }
  }

  const orderedNeedsYou = useOldestFirst(state?.needsYou ?? NO_ITEMS);
  const openNeedsYou = useMemo(
    () => orderedNeedsYou.filter((i) => !hidden.has(i.id) && !hidden.has(`later:${i.id}`)),
    [orderedNeedsYou, hidden]
  );
  const openLater = useMemo(() => {
    const putOff = orderedNeedsYou.flatMap((i) => (i.kind === "post" && hidden.has(`later:${i.id}`) ? i : []));
    return laterFrom(state?.todos ?? [], putOff).filter((t) => !hidden.has(t.id));
  }, [state?.todos, orderedNeedsYou, hidden]);

  // From the first question on, since that is what they are for
  const hadQuestion = useRef(false);
  hadQuestion.current ||= openNeedsYou.length > 0;
  const offersAlerts = alertsAsk && hadQuestion.current;

  const tasks = useMemo(() => taskList(state ?? { todos: [] }, hidden), [state, hidden]);
  const saved = useMemo(() => savedAs(tasks.open), [tasks.open]);
  const [tasksSeen, setTasksSeen] = useState(() => readStored(TASKS_SEEN));
  const freshTasks = newTasks(tasks.open, tasksSeen);
  useEffect(() => {
    if (page !== "tasks" || !heard || freshTasks === 0) return;
    const look = () => {
      if (document.hidden) return;
      const last = lastFromAgents(tasks.open);
      setTasksSeen(last);
      writeStored(TASKS_SEEN, last);
    };
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, [page, heard, freshTasks, tasks.open]);

  // The state saved from last time is cut short, so it can't say where older posts start
  const live = state !== initialCachedState;
  const confirms = useConfirms({
    stamp: state?.confirm,
    // The demo has no devices to ask about
    live: live && !state?.demo,
    onFirst: (id) => pendingItem === null && cardsRef.current?.offer(id),
  });
  /** Those you can see. */
  const [confirmsSeen, setConfirmsSeen] = useState<readonly string[]>([]);
  const seeConfirm = (id: string, inSight: boolean) =>
    setConfirmsSeen((seen) => (seen.includes(id) === inSight ? seen : inSight ? [...seen, id] : seen.filter((other) => other !== id)));
  useConfirmNotice(confirms.cards.find((c) => !confirmsSeen.includes(c.id)), (id) => openItemRef.current(id));

  const needsYouCount = openNeedsYou.length;
  /** The app's icon has only the questions, which is what alerts count. */
  const waitingCount = needsYouCount + confirms.cards.length;
  const needsYouIds = openNeedsYou.map((i) => i.id).join("\n");

  // One that is back at once, as when a phone wakes up, never shows
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (connected) return setLost(false);
    const timer = setTimeout(() => setLost(true), LOST_AFTER_MS);
    return () => clearTimeout(timer);
  }, [connected]);
  const light = lightFor(!lost, waitingCount);
  useEffect(() => showInTab(light), [light]);

  useEffect(() => {
    document.title = waitingCount > 0 ? `(${waitingCount}) Board` : "Board";
  }, [waitingCount]);

  useEffect(() => {
    // A saved board can be older than the last alert, which brought a number of its own
    if (!heard) return;
    const nav = navigator as Navigator & {
      setAppBadge?: (n: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    const setBadge = () => {
      if (inApp()) return tellApp("badge", { count: needsYouCount, items: needsYouIds.split("\n") });
      void (needsYouCount > 0 ? nav.setAppBadge?.(needsYouCount) : nav.clearAppBadge?.())?.catch(() => {});
    };
    setBadge();
    // An alert that came while this was open may have counted a question you had just answered
    const onHide = () => {
      if (document.visibilityState === "hidden" && connected) setBadge();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [needsYouCount, needsYouIds, heard, connected]);

  const repoNames = useMemo(() => {
    if (!state) return [];
    const active = new Set<string>();
    const all = new Map<string, string>();
    const add = (name: string | null, isActive = false) => {
      if (!name) return;
      const id = name.toLowerCase();
      if (!all.has(id)) all.set(id, name);
      if (isActive) active.add(id);
    };
    for (const i of state.needsYou) add(i.repo, true);
    for (const p of state.todos ?? []) if (!isTask(p)) add(p.repo, true);
    for (const a of state.now.agents) add(a.repo, true);
    for (const t of state.now.t3Threads) {
      if (t.isSubagent) continue;
      const liveOrFailed =
        isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0 || isFailedT3Status(t.runStatus);
      // Only surface projects that actually have a visible row (skip idle/settled threads)
      if (!liveOrFailed) continue;
      add(t.projectTitle, true);
      if (t.post) add(t.post.repo, true);
    }
    for (const p of state.stream) add(p.repo);
    // Keep the selected repo even after its last item ages out
    add(activeRepo);

    return [...all]
      .sort(([a, an], [b, bn]) => {
        const hot = Number(active.has(b)) - Number(active.has(a));
        return hot || an.localeCompare(bn);
      })
      .map(([, name]) => name);
  }, [state, activeRepo]);
  const repos = useStableOrder(repoNames, (r) => r.toLowerCase());

  // Remembered on this device, like a draft
  const [clearedAnswers, setClearedAnswer] = useDrafts("bodo:cleared-answers");

  const repoPulse = useMemo(() => {
    const map = new Map<string, Pulse>();
    const get = (repo: string | null) => {
      if (!repo) return null;
      const id = repo.toLowerCase();
      let entry = map.get(id);
      if (!entry) {
        entry = { waiting: 0, running: 0, failed: 0 };
        map.set(id, entry);
      }
      return entry;
    };
    const needsYouPostIds = new Set<string>();
    const needsYouThreads = new Set<string>();
    for (const i of orderedNeedsYou) {
      if (i.kind === "post") needsYouPostIds.add(i.postId);
      else if (i.kind === "t3-request") needsYouThreads.add(`${i.host}:${i.threadId}`);
    }
    for (const i of [...openNeedsYou, ...openLater]) {
      const entry = get(i.repo);
      if (entry) entry.waiting += 1;
    }
    for (const a of state?.now.agents ?? []) {
      if (needsYouPostIds.has(a.postId) || a.state !== "working" || a.quiet) continue;
      const entry = get(a.repo);
      if (entry) entry.running += 1;
    }
    for (const t of state?.now.t3Threads ?? []) {
      if (t.isSubagent || needsYouThreads.has(`${t.host}:${t.id}`)) continue;
      const repo = t.post?.repo || t.projectTitle;
      const live = isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
      const failed = !live && isFailedT3Status(t.runStatus);
      const entry = get(repo);
      if (!entry) continue;
      if (live) entry.running += 1;
      else if (failed) entry.failed += 1;
    }
    return map;
  }, [state, openNeedsYou, openLater, orderedNeedsYou]);

  const older = useOlderPosts(searchQuery, activeRepo, kind, live ? (state?.stream ?? null) : null, !scrolled && !page);
  const held = useHeldPreviews(live ? state?.heldPreviews : undefined);
  // A post can drop off the end of the board while you are reading there, and its link with it
  const linksSeen = useRef<Record<string, LinkPreview>>({});
  const previews = useMemo(() => {
    const found = state?.settings?.linkPreviews === false ? {} : (linksSeen.current = { ...linksSeen.current, ...older.previews, ...held.mine, ...state?.previews });
    return { boardUrl: state?.boardUrl, found };
  }, [state?.previews, state?.settings?.linkPreviews, state?.boardUrl, older.previews, held.mine]);
  olderRef.current = (changed) => {
    if (older.posts.some((p) => p.id === changed)) void older.refresh();
  };

  const projectIcons = useMemo(() => {
    const icons = new Map<string, NonNullable<T3Project["icon"]>>();
    for (const n of state?.nodes ?? []) {
      for (const p of n.projects) if (p.icon) icons.set(p.title.toLowerCase(), p.icon);
    }
    return icons;
  }, [state?.nodes]);

  const projectLogos = useMemo(() => {
    const logos = new Map<string, ProjectLogo>();
    const all = (state?.nodes ?? []).flatMap((n) => n.projects);
    const folder = (p: T3Project) => p.workspaceRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? p.title;
    // A project's title counts for more than another one's folder
    for (const name of [folder, (p: T3Project) => p.title]) {
      for (const p of all) if (p.logo) logos.set(name(p).toLowerCase(), p.logo);
    }
    return logos;
  }, [state?.nodes]);

  const multiHost = useMemo(() => {
    if (!state) return false;
    const hosts = new Set<string>();
    for (const n of state.nodes) hosts.add(n.host);
    for (const a of state.now.agents) hosts.add(a.host);
    for (const p of state.stream.slice(0, 15)) hosts.add(p.host);
    return hosts.size > 1;
  }, [state]);

  const filtered = useMemo(() => {
    if (!state) return null;
    const matchRepo = (r: string | null) =>
      !activeRepo || (r !== null && r.toLowerCase() === activeRepo.toLowerCase());

    const tokens = searchWords(searchQuery);
    const matchText = (...fields: Array<string | null | undefined>) => {
      if (tokens.length === 0) return true;
      const hay = fields.filter(Boolean).join(" ").toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    };
    // The same fields the server looks in, or what it finds could be dropped here
    const said = (replies: Reply[]) => replies.map((r) => `${r.author} ${r.message}`);
    const matchPost = (p: Post) =>
      matchText(
        p.message,
        p.details,
        p.repo,
        p.agent,
        p.topic,
        p.branch,
        p.actionUrl,
        p.rexBlock,
        p.rexSession,
        ...(p.links ?? []).flatMap((l) => [l.url, l.name]),
        ...said(p.replies)
      );

    const waits = (i: Question) =>
      ((i.kind === "t3-question" && i.repo === null) || matchRepo(i.repo)) &&
      matchText(i.title, i.message, i.actor, i.repo, i.host,
        ...(i.kind === "post"
          ? [i.details, i.branch, i.actionUrl, i.rexBlock, i.rexSession, ...said(i.replies)]
          : []));
    // Asking for one kind of post is asking for the feed
    const needsYou = kind ? [] : openNeedsYou.filter(waits);
    const later = kind ? [] : openLater.filter(waits);
    // Whatever project you look at. Only a search leaves them out
    const toConfirm = tokens.length > 0 ? [] : confirms.cards;
    const waiting = toConfirm.length + (kind ? [...openNeedsYou, ...openLater].filter(waits).length : needsYou.length + later.length);
    // They have a page of their own, and are here only when you look for one
    const found = tokens.length > 0 && !kind ? taskList(state, hidden, older.posts) : { open: [], done: [] };
    const isFound = (p: Post) => matchRepo(p.repo) && matchPost(p);
    const tasks = { open: found.open.filter(isFound), done: found.done.filter(isFound) };

    // An agent waiting on you is shown only by its question, including while the answer can still be undone
    const needsYouPostIds = new Set<string>();
    const needsYouThreads = new Set<string>();
    for (const i of orderedNeedsYou) {
      if (i.kind === "post") needsYouPostIds.add(i.postId);
      else if (i.kind === "t3-request") needsYouThreads.add(`${i.host}:${i.threadId}`);
    }

    const undelivered = (state.undelivered ?? []).filter(
      (p) =>
        !kind &&
        matchRepo(p.repo) &&
        !hidden.has(`post:${p.id}`) &&
        // Its card says so
        !(p.resolvedAt === null && p.deferred && lastWord(p)?.message === STILL_NEEDED) &&
        matchPost(p)
    );

    const agents = state.now.agents.filter(
      (a) =>
        matchRepo(a.repo) &&
        !needsYouPostIds.has(a.postId) &&
        matchText(a.message, a.repo, a.agent, a.branch, a.host, a.rexBlock, a.rexSession)
    );

    const t3Threads = state.now.t3Threads.filter(
      (t) =>
        (matchRepo(t.projectTitle) || (t.post && matchRepo(t.post.repo))) &&
        !needsYouThreads.has(`${t.host}:${t.id}`) &&
        matchText(
          t.title,
          t.projectTitle,
          t.branch,
          t.provider,
          t.latestAsk,
          t.latestMessage,
          t.post?.message,
          t.post?.agent
        )
    );

    // What is still open has a card instead
    const stream = withOlder(state.stream, older.posts).filter((p) => kindOf(p) && !isTask(p) && matchRepo(p.repo) && matchPost(p));

    const threads = t3Threads.filter((t) => !t.isSubagent);
    const isLive = (t: (typeof threads)[number]) =>
      isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
    const working =
      agents.filter((a) => a.state === "working" && !a.quiet).length + threads.filter(isLive).length;
    const failed = threads.filter((t) => isFailedT3Status(t.runStatus) && !isLive(t)).length;
    return { needsYou, later, toConfirm, tasks, waiting, undelivered, t3Threads, agents, stream, working, failed };
  }, [state, activeRepo, kind, openNeedsYou, openLater, orderedNeedsYou, hidden, searchQuery, older.posts, confirms.cards]);

  // Tick faster (10s) when agents are actively running so durations feel live
  const hasLiveWork = (filtered?.working ?? 0) > 0;
  useEffect(() => {
    if (!hasLiveWork) return;
    const id = setInterval(() => setTick((t) => t + 1), 10_000);
    return () => clearInterval(id);
  }, [hasLiveWork]);

  // Celebratory "All clear" micro-moment when the last card clears
  const [justCleared, setJustCleared] = useState(false);
  const prevNeedsRef = useRef<{ count: number; view: string } | null>(null);
  const visibleNeedsCount = filtered?.waiting ?? 0;
  // Picking a project or typing a filter hides cards without answering them
  const needsView = `${activeRepo ?? ""}\n${searchQuery.trim()}`;
  useEffect(() => {
    if (!filtered) return;
    const prev = prevNeedsRef.current;
    prevNeedsRef.current = { count: visibleNeedsCount, view: needsView };
    if (visibleNeedsCount > 0 || prev?.view !== needsView) setJustCleared(false);
    else if (prev.count > 0) setJustCleared(true);
  }, [filtered, visibleNeedsCount, needsView]);
  useEffect(() => {
    if (!justCleared) return;
    haptic("light");
    const h2 = setTimeout(() => haptic("medium"), 95);
    const t = setTimeout(() => setJustCleared(false), 4500);
    return () => {
      clearTimeout(h2);
      clearTimeout(t);
    };
  }, [justCleared]);

  // What counts as news. An entry's key changes when the same row has something new to say (it failed,
  // or restarted). Known also while it has no row, so that one is not news once it gets there
  const known = useMemo(() => {
    const known = new Map<string, string>();
    for (const i of orderedNeedsYou) known.set(`n:${i.id}`, `n:${i.id}`);
    for (const a of state?.now.agents ?? []) known.set(agentMotionId(a), agentMotionId(a));
    for (const t of state?.now.t3Threads ?? []) {
      if (t.isSubagent) continue;
      const id = threadMotionId(t);
      // Still known if it splits off again, like when its machine goes to sleep
      if (t.post) known.set(agentMotionId({ key: t.post.presenceKey }), id);
      const live = isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
      const failed = !live && isFailedT3Status(t.runStatus);
      if (live || failed) known.set(`${id}:${failed ? "failed" : "live"}`, id);
    }
    // From all posts, so one whose card you answered isn't news
    for (const p of state?.todos ?? []) if (!isTask(p)) known.set(`n:post:${p.id}`, `n:post:${p.id}`);
    for (const p of [...(state?.todos ?? []), ...(state?.doneTasks ?? [])]) if (isTask(p)) known.set(`t:${p.id}`, `t:${p.id}`);
    for (const p of state?.stream ?? []) known.set(`p:${p.id}`, `p:${p.id}`);
    return known;
  }, [state, orderedNeedsYou]);

  /** The row, or the stack that has the card somewhere under the top one. */
  const placeOf = (id: string) =>
    rowFor(id) ??
    ([...(filtered?.needsYou ?? []), ...(filtered?.later ?? [])].some((i) => `n:${i.id}` === id)
      ? document.querySelector<HTMLElement>("[data-stack]")
      : null);
  const topOf = (id: string) => placeOf(id)?.getBoundingClientRect().top ?? 0;
  // Came in above where you had scrolled to
  const [newIds, setNewIds] = useState<string[]>([]);
  useEffect(() => setNewIds([]), [page, activeRepo, kind, searchQuery]);
  const showMissed = (ids: string[]) => {
    const above = ids.filter((id) => topOf(id) < 0);
    if (above.length > 0) setNewIds((prev) => [...new Set([...above, ...prev])]);
  };
  const newQuestions = openNeedsYou.filter((i) => newIds.includes(`n:${i.id}`));
  const news =
    newQuestions.length > 0
      ? `${formatCount(newQuestions.length)} new question${newQuestions.length === 1 ? "" : "s"}`
      : newIds.length > 0
        ? `${formatCount(newIds.length)} new`
        : null;
  const showNew = () => {
    setNewIds([]);
    if (newQuestions[0]) return openItem(newQuestions[0].id);
    const top = newIds.toSorted((a, b) => topOf(a) - topOf(b))[0]!;
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    placeOf(top)?.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
  };
  // Once you get to the row yourself, or it has gone since, there is nothing left to announce
  const gotToRef = useRef<(id: string) => boolean>(() => false);
  gotToRef.current = (id) => {
    if (document.querySelector("[data-post-page]")) return false;
    const top = topOf(id);
    return top >= 0 && top + 48 <= pageBottom();
  };
  const hasNews = newIds.length > 0;
  useEffect(() => {
    if (!hasNews) return;
    const timer = setInterval(
      () => setNewIds((prev) => (prev.some(gotToRef.current) ? prev.filter((id) => !gotToRef.current(id)) : prev)),
      400
    );
    return () => clearInterval(timer);
  }, [hasNews]);

  const jumpToSection = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    haptic("light");
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  };

  /** Brings a question to the top of the stack, and the stack into view. */
  const openItem = (id: string) => {
    if (closePost(() => openItemRef.current(id))) return;
    confirms.busy();
    cardsRef.current?.putAway();
    if (page) flushSync(closePage);
    const go = () => {
      cardsRef.current?.open(id);
      const row = rowFor(`n:${id}`);
      if (!row) return false;
      const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
      const stacked = row.hasAttribute("data-stack");
      if (stacked) showStackStart(smooth ? "smooth" : "instant");
      else row.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
      // On top of the stack it needs no ring to be found
      const options = { preventScroll: true, ...(stacked && { focusVisible: false }) };
      (stacked ? row.querySelector<HTMLElement>("[data-nav-item]") : row)?.focus(options);
      return true;
    };
    if (go()) return;
    // It is filtered out
    flushSync(() => {
      showEverything();
      clearSearch();
    });
    go();
  };

  const showEverything = () => {
    setRepo(null);
    setKind(null);
  };
  const openItemRef = useRef(openItem);
  openItemRef.current = openItem;

  useEffect(() => {
    if (!pendingItem) return;
    const task = [...tasks.open, ...tasks.done].find((p) => `post:${p.id}` === pendingItem);
    if (!task && ![...openNeedsYou, ...openLater, ...confirms.cards].some((i) => i.id === pendingItem)) return;
    setPendingItem(null);
    // Outside the effect, where it can switch the page or the repo filter at once
    queueMicrotask(() => {
      if (!task) return openItem(pendingItem);
      const go = () => {
        flushSync(() => tabRef.current("tasks"));
        setOpenTask(task.id);
      };
      if (!closePost(go)) go();
    });
  }, [pendingItem, openNeedsYou, openLater, confirms.cards, tasks]);

  // By what you wrote, since you can write on a task again. "1" is from before that
  const isCleared = (p: Post) => ["1", lastSaid(p)?.id].includes(clearedAnswers[p.id] ?? "");
  const undelivered = (filtered?.undelivered ?? []).filter((p) => isUndelivered(p) && !isCleared(p));
  const undeliveredIds = new Set(undelivered.map((p) => p.id));
  const hasSearch = searchQuery.trim().length > 0;
  const isBrandNewEmpty =
    filtered &&
    !activeRepo &&
    !kind &&
    !hasSearch &&
    filtered.waiting === 0 &&
    tasks.open.length + tasks.done.length === 0 &&
    filtered.agents.length === 0 &&
    filtered.t3Threads.length === 0 &&
    filtered.stream.length === 0;

  const nothingFound =
    filtered &&
    filtered.waiting + filtered.tasks.open.length + filtered.tasks.done.length + filtered.agents.length + filtered.stream.length === 0 &&
    !filtered.t3Threads.some((t) => !t.isSubagent);

  // Not worth saying about a board from moments ago
  const age =
    heardAt.current && Date.now() - heardAt.current > 60_000 ? ago(new Date(heardAt.current).toISOString()) : "";
  const tab: Tab = page ?? (searchOpen || hasSearch ? "search" : "home");
  const toTop = (smooth: boolean) =>
    window.scrollTo({
      top: 0,
      behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant",
    });
  /** Changes what the page shows, from its top. */
  const look = (change: () => void) => {
    flushSync(change);
    toTop(false);
  };
  const selectTab = (next: Tab) => {
    const does = tabTap(next, tab, inside);
    if (does === "first page") return slidePages("out", () => openPage("settings"));
    if (does === "top") return toTop(true);
    if (next !== "home") keepBoard();
    if (next === "settings" || next === "tasks") {
      clearSearch();
      openPage(next);
      return;
    }
    if (page) flushSync(closePage);
    if (next === "home") {
      if (tab === "search") {
        clearSearch();
        toTop(false);
      }
      return;
    }
    // Focused in the same tap, or a phone won't bring up its keyboard
    flushSync(openSearch);
    toTop(false);
    searchInputRef.current?.focus();
  };

  const tabRef = useRef(selectTab);
  tabRef.current = selectTab;
  useEffect(() => setOpenTask(null), [tab]);

  // One that is only saved from last time can't say what you may do here
  const readOnly = live && (!state?.settings || !state.doneTasks);
  const taskChanges = waiting.filter((o) => isTaskAction(o.id));
  const taskView = {
    openId: openTask,
    onOpen: setOpenTask,
    readOnly,
    send,
    takeBack,
    sendNow,
    acting: hidden,
    waiting: taskChanges,
    onRefresh: () => void fetchState(),
    onAnswer: (postId: string) => openItem(`post:${postId}`),
  };

  useSwipeBack(
    tab !== "home" && !keepsHistory(),
    () => (inside ? copyBoard({ level: path.length - 1, scroll: scrollUnder() }) : boardCopy.current),
    () => {
      if (inside) return up();
      clearSearch();
      closePage();
    }
  );

  const searchField = (searchOpen || hasSearch) && (
    <div className="mb-3 flex items-center gap-2 rounded-xl border border-foreground/12 bg-card px-3 py-1.5 shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-[border-color,box-shadow] focus-within:border-foreground/30 focus-within:ring-2 focus-within:ring-foreground/[0.06] dark:border-white/12 dark:shadow-none dark:focus-within:border-white/30 dark:focus-within:ring-white/[0.07]">
      <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <input
        ref={searchInputRef}
        type="search"
        aria-label="Search"
        placeholder="Search posts, tasks and agents"
        maxLength={MAX_SEARCH}
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            clearSearch();
          }
        }}
        className="h-7 w-full min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground/75 pointer-fine:text-[15px] [&::-webkit-search-cancel-button]:hidden"
      />
      <button
        type="button"
        aria-label="Close search"
        onClick={clearSearch}
        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <div className="relative min-h-dvh isolate">
      {/* Clipped, or a page on its way out briefly counts toward the width and the scroll position jumps */}
      <div id={BEHIND_PAGE} className="overflow-x-clip">
      <header
        className={cn(
          "board-header sticky top-0 z-30 select-none border-b transition-[border-color] duration-(--duration-state)",
          scrolled ? "border-border/70" : "border-transparent"
        )}
        style={{ paddingTop: "var(--board-header-inset)" }}
      >
        <div
          aria-hidden="true"
          className={cn(
            "board-header-backdrop pointer-events-none absolute inset-x-0 bottom-0 bg-background/90 backdrop-blur-xl backdrop-saturate-180 transition-opacity duration-(--duration-state)",
            scrolled ? "opacity-100" : "opacity-0"
          )}
          // Behind the clock iOS paints a page from the Home Screen itself, but not one in an app
          style={{ top: inApp() ? 0 : "env(safe-area-inset-top, 0px)" }}
        />
        <div
          className={cn(
            "relative z-10 mx-auto flex h-13 max-w-[680px] items-center justify-between gap-3",
            // Beside the project there isn't room for the keys as well as what Board has to say
            !page && "has-data-line:[&_kbd]:hidden has-data-offline:[&_kbd]:hidden"
          )}
          style={{
            paddingRight: "calc(var(--board-page-x) + env(safe-area-inset-right, 0px))",
            paddingLeft: "calc(var(--board-page-x) + env(safe-area-inset-left, 0px))",
          }}
        >
          <div
            className={cn(
              "group/brand flex min-w-0 shrink-[9999] items-center gap-1.5 has-data-line:min-w-40",
              // The project's name gives way first. A long message takes a second line before that.
              !page && "sm:max-w-58 sm:shrink-0"
            )}
          >
            <button
              type="button"
              onClick={() => {
                if (window.scrollY > 12) {
                  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
                  window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
                }
              }}
              className={cn(
                "board-brand inline-flex items-center gap-1.5 rounded-md sm:shrink-0 transition-[scale] duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                scrolled ? "cursor-pointer active:scale-[0.97]" : "cursor-default"
              )}
            >
              {/* Starts where the words below do, and is level with the middle of the name */}
              <Logo light={light} className="-ml-px translate-y-px" />
              <span className="inline-grid items-center justify-items-start overflow-hidden max-sm:group-has-data-line/brand:hidden text-[15px] font-semibold leading-tight text-foreground">
                <span className="board-wordmark-en">Board</span>
                <span aria-hidden="true" className="board-wordmark-ja select-none">
                  ボード
                </span>
              </span>
            </button>
            <HeaderLine
              offline={!connected && state !== null}
              closed={closed}
              onRetry={() => void fetchState()}
              news={news}
              onNews={showNew}
              onLost={() => {
                seeLost();
                if (page === "settings") flushSync(closePage);
                jumpToSection("not-sent");
              }}
            />
          </div>
          <div className="flex min-w-0 items-center gap-1">
            {state && !page && !isBrandNewEmpty && (
              <FeedMenu
                repos={repos}
                pulse={repoPulse}
                repo={activeRepo}
                onRepo={(repo) => look(() => setRepo(repo))}
                kind={kind}
                onKind={(kind) =>
                  look(() => {
                    setKind(kind);
                    setShowRunning(false);
                  })
                }
                onEverything={() => look(showEverything)}
                onCompose={() => openComposer()}
              />
            )}
            {state && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={freshTasks > 0 && page !== "tasks" ? `Tasks, ${freshTasks} new` : "Tasks"}
                aria-current={page === "tasks" ? "page" : undefined}
                className={cn("gap-1.5 text-muted-foreground max-sm:hidden", page === "tasks" && "bg-muted text-foreground")}
                onClick={() => (page === "tasks" ? closePage() : selectTab("tasks"))}
              >
                <span className="relative">
                  <CircleCheck className="size-3.5" aria-hidden="true" />
                  {freshTasks > 0 && page !== "tasks" && (
                    <span aria-hidden="true" className="absolute -top-0.5 -right-1 size-1.5 rounded-full bg-foreground ring-2 ring-background" />
                  )}
                </span>
                <span>Tasks</span>
                <Kbd aria-hidden="true" className="pointer-coarse:hidden">
                  T
                </Kbd>
              </Button>
            )}
            {state && (
              <Button
                variant="ghost"
                size="sm"
                aria-label="Search"
                aria-expanded={searchOpen || hasSearch}
                className={cn(
                  "gap-1.5 text-muted-foreground max-sm:hidden",
                  (searchOpen || hasSearch) && "bg-muted text-foreground"
                )}
                onClick={() => (searchOpen && !hasSearch ? setSearchOpen(false) : startSearch())}
              >
                <Search className="size-3.5" aria-hidden="true" />
                <span>Search</span>
                <Kbd aria-hidden="true" className="pointer-coarse:hidden max-sm:hidden">
                  /
                </Kbd>
              </Button>
            )}
            {state && (
              <Button
                variant="ghost"
                size="sm"
                data-shortcut="c"
                className="gap-1.5 text-muted-foreground max-sm:hidden"
                onClick={() => openComposer()}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>New</span>
                <Kbd aria-hidden="true" className="pointer-coarse:hidden">
                  C
                </Kbd>
              </Button>
            )}
            {state && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Settings"
                aria-current={page === "settings" ? "page" : undefined}
                className={cn("-mr-2 text-muted-foreground max-sm:hidden", page === "settings" && "bg-muted text-foreground")}
                onClick={() => (page === "settings" && !inside ? closePage() : selectTab("settings"))}
              >
                <Settings aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </header>

      <div
        aria-hidden={ptr.pullPx === 0 && !ptr.refreshing}
        className="pointer-events-none fixed inset-x-0 z-20 flex justify-center select-none"
        style={{ top: "calc(3.25rem + var(--board-header-inset))" }}
      >
        <div
          className={cn(
            "flex size-8 items-center justify-center rounded-full bg-card text-muted-foreground shadow-(--elevation-popup)",
            (ptr.refreshing || ptr.pullPx === 0) &&
              "transition-[transform,opacity] duration-[220ms] ease-(--easing-enter) motion-reduce:transition-opacity"
          )}
          style={{
            opacity: ptr.refreshing ? 1 : Math.min(1, ptr.pullPx / 32),
            transform: `translate3d(0, ${Math.round(ptr.pullPx > 0 || ptr.refreshing ? Math.max(8, ptr.pullPx - 28) : -12)}px, 0) scale(${ptr.refreshing ? 1 : 0.72 + Math.min(0.28, (ptr.pullPx / ptr.threshold) * 0.28)})`,
          }}
        >
          {ptr.refreshing ? (
            <Loader2 className="size-4 animate-[spin_700ms_linear_infinite] text-foreground motion-reduce:animate-none" />
          ) : (
            <ArrowDown
              className={cn(
                "size-4 transition-transform duration-(--duration-state) ease-(--easing-state)",
                ptr.ready && "rotate-180 text-foreground"
              )}
            />
          )}
        </div>
      </div>

      <main
        className="mx-auto max-w-[680px]"
        style={{
          paddingTop: "1rem",
          paddingRight: "calc(var(--board-page-x) + env(safe-area-inset-right, 0px))",
          paddingBottom: "calc(3rem + var(--board-tab-bar) + env(safe-area-inset-bottom, 0px))",
          paddingLeft: "calc(var(--board-page-x) + env(safe-area-inset-left, 0px))",
        }}
      >
      {/* The other pages show their name */}
      {!page && <h1 className="sr-only">{TABS.find((t) => t.id === tab)!.label}</h1>}

      {!filtered ? (
        loadFailed ? (
          <div
            className="flex items-center justify-between gap-3 rounded-lg bg-muted/70 px-3 py-2 text-xs text-muted-foreground ring-1 ring-border"
            role="alert"
          >
            <span>{closed ?? "Could not reach Board."}</span>
            <Button variant="ghost" size="xs" onClick={() => void fetchState()}>
              Retry
            </Button>
          </div>
        ) : (
          <div aria-label="Connecting" role="status" className="animate-pulse motion-reduce:animate-none">
            {["w-4/5", "w-3/5", "w-2/3"].map((width) => (
              <div key={width} className={cn(postGrid, "pt-3 pb-6")}>
                <div className={avatarColumn}>
                  <div className={cn(avatarClass, "bg-foreground/8")} />
                </div>
                <div className="flex flex-col gap-2.5 pt-1.5">
                  <div className="h-3 w-28 rounded-full bg-foreground/8" />
                  <div className="h-3 w-full rounded-full bg-foreground/5" />
                  <div className={cn("h-3 rounded-full bg-foreground/5", width)} />
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        <ProjectIconsContext.Provider value={projectIcons}>
        <ProjectLogosContext.Provider value={projectLogos}>
        <PreviewsContext.Provider value={previews}>
        <WaitingContext.Provider value={waitingCount}>
        <BoardMotion known={known} scope={`${activeRepo} ${kind} ${page}`} onMissed={showMissed}>
          {page === "settings" && state ? (
            <SettingsPage
              state={state}
              version={BUILD}
              path={path}
              onOpen={(id) => slidePages("in", () => openInside(id))}
              onUp={() => slidePages("out", up)}
              onBack={closePage}
              onRefresh={fetchState}
              onShortcuts={() => setShortcutsOpen(true)}
              alertsEnabled={alertsEnabled}
              alertsHint={alertsHint}
              onToggleAlerts={() => void toggleAlerts()}
              pushOn={pushOn}
              alertsThrough={alertsThrough}
              showsQuestion={questionInAlerts}
              onToggleQuestion={(on) => void toggleQuestion(on)}
              testHint={testHint}
              onTestAlert={() => void sendTestAlert()}
            />
          ) : page === "tasks" ? (
            <>
              <LostAnswers />
              <Tasks {...tasks} {...taskView} onBack={closePage} />
            </>
          ) : isBrandNewEmpty ? (
            <Empty variant="outline">
              <EmptyHeader>
                <EmptyTitle>Board is ready</EmptyTitle>
                <EmptyDescription>
                  Point any agent on your tailnet at it, and updates, active T3 threads and decisions needing your input
                  appear here live.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={() => selectTab("settings")}>
                  Connect an agent
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
          <>
            {state?.demo && !hasSearch && !searchOpen && <DemoLine />}
            {searchField}
            {!hasSearch && (
            <div className="mb-2 select-none">
              {/* In the place of the line under it, so nothing moves when it goes */}
              {justCleared ? (
                <div data-motion="status" className="-my-1 flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-success/15 text-success"
                  >
                    <svg viewBox="0 0 16 16" width={14} height={14} className="size-3.5" fill="none">
                      <path
                        d="M3.25 8.5L6.5 11.75L12.75 4.75"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="board-check-path"
                      />
                    </svg>
                  </span>
                  <p className="text-[20px] leading-7 font-semibold tracking-[-0.015em] text-foreground">All clear</p>
                </div>
              ) : (
              <p data-motion="status" className="text-[13px] leading-5 text-muted-foreground tabular-nums">
                {/* Where it would take a second line, and push the questions down, only a screen reader says it */}
                {!connected && age && <span className="board-late max-[374px]:sr-only">{`As of ${age}: `}</span>}
                {filtered.waiting > 0 && `${formatCount(filtered.waiting)} waiting on you, `}
                {filtered.working > 0 ? (
                  <button
                    type="button"
                    aria-expanded={showRunning}
                    onClick={() => {
                      flushSync(() => setShowRunning(!showRunning));
                      if (!showRunning) jumpToSection("in-progress");
                    }}
                    className={cn(jumpClass, "inline-flex items-center gap-0.5")}
                  >
                    {formatCount(filtered.working)} running
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        "-mr-0.5 size-3.5 transition-transform duration-(--duration-state) ease-(--easing-state)",
                        showRunning && "rotate-180"
                      )}
                    />
                  </button>
                ) : (
                  filtered.waiting > 0 ? "nothing running" : "Nothing running"
                )}
                {filtered.failed > 0 && (
                  <>
                    {", "}
                    <button
                      type="button"
                      onClick={() => {
                        flushSync(() => setKind(null));
                        jumpToSection("failed");
                      }}
                      className={cn(jumpClass, "text-destructive hover:text-destructive")}
                    >
                      {formatCount(filtered.failed)} failed
                    </button>
                  </>
                )}
              </p>
              )}
            </div>
            )}
            <NeedsYou
              ref={cardsRef}
              items={filtered.needsYou}
              later={filtered.later}
              confirms={filtered.toConfirm}
              onConfirm={(item, what) => void confirms.answer(item, what)}
              onSight={seeConfirm}
              searching={hasSearch}
              scope={`${activeRepo ?? ""} ${kind ?? ""}`}
              live={live}
              multiHost={multiHost}
              defer={defer}
              send={send}
              singleTaps={singleTaps}
              acting={hidden}
            />
            {/* These come and go by themselves, so they are under the questions and not over them */}
            {offersAlerts && !hasSearch && (
              <AlertsOffer through={alertsThrough} demo={state?.demo === true} onAnswer={answerOffer} />
            )}
            <LostAnswers />
            <WaitingAnswers answers={waiting.filter((o) => !isTaskAction(o.id))} connected={connected} onUndo={undoWaiting} />
            <UndeliveredAnswers
              posts={undelivered}
              onClear={(p) => setClearedAnswer(p.id, lastSaid(p)?.id ?? "1")}
              onRefresh={() => void fetchState()}
            />
            {(held.missing || older.held) && <HeldPreviews />}
            {hasSearch && <Tasks searching {...filtered.tasks} {...taskView} />}
            {(!kind || showRunning) && (
              <NowSection
                t3Threads={filtered.t3Threads}
                agents={filtered.agents}
                multiHost={multiHost}
                repoFilter={activeRepo}
                open={showRunning || hasSearch}
                onRefresh={() => void fetchState()}
              />
            )}
            <StreamSection
              posts={filtered.stream.filter((p) => !undeliveredIds.has(p.id))}
              kind={kind}
              repoFilter={activeRepo}
              onRefresh={() => void fetchState()}
              saved={saved}
              onSave={readOnly ? undefined : (post, task) => toggleSaved(post, task, state?.todos ?? [], taskView)}
            />
            <FeedEnd
              status={older.status}
              view={older.key}
              onLoad={older.load}
              query={searchQuery.trim()}
              narrowed={activeRepo !== null || kind !== null}
              onEverything={() => look(showEverything)}
              empty={Boolean(nothingFound)}
            />
          </>
          )}
        </BoardMotion>
        </WaitingContext.Provider>
        </PreviewsContext.Provider>
        </ProjectLogosContext.Provider>
        </ProjectIconsContext.Provider>
      )}
      </main>
      </div>

      {state && (
        <>
          <ComposerModal
            open={composerOpen}
            onOpenChange={(next) => {
              setComposerOpen(next);
              if (!next) setComposerMode(undefined);
            }}
            nodes={state.nodes}
            hooks={state.hooks ?? []}
            repos={repos}
            hubHost={state.hubHost}
            initialMode={composerMode}
            defaultRepo={activeRepo}
            onCreated={() => void fetchState()}
          />
          <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
          <ConfirmBrowser stamp={state.confirm} />
        </>
      )}
      <p className="sr-only" role="status">
        {state && (waitingCount === 1 ? "1 item needs you" : `${waitingCount} items need you`)}
      </p>
      {state && <TabBar current={tab} waiting={waitingCount} tasks={freshTasks} onSelect={selectTab} />}
    </div>
  );
}
