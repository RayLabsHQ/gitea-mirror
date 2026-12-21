import * as React from "react";
import { useState, useEffect, createContext, useContext, useCallback, useRef } from "react";
import { usePageInFocus } from "./usePageInFocus";
import { useConfigStatus } from "./useConfigStatus";

interface LiveRefreshContextType {
  isLiveEnabled: boolean;
  toggleLive: () => void;
  registerRefreshCallback: (callback: () => void) => () => void;
  /** Read again what the page shows, without a loading state. */
  refreshNow: () => void;
}

const LiveRefreshContext = createContext<LiveRefreshContextType | undefined>(undefined);

const LIVE_REFRESH_INTERVAL = 3000; // 3 seconds
/** Away for less than this, the event stream sends what was missed (EVENT_REPLAY_SECONDS). */
const SHORT_ABSENCE_MS = 10_000;
// Kept in localStorage, so the browser remembers LIVE until it is turned off (#792).
const STORAGE_KEY = 'gitea-mirror-live-refresh';

export function LiveRefreshProvider({ children }: { children: React.ReactNode }) {
  const [isLiveEnabled, setIsLiveEnabled] = useState<boolean>(false);
  const isPageInFocus = usePageInFocus();
  const { isFullyConfigured } = useConfigStatus();
  const refreshCallbacksRef = useRef<Set<() => void>>(new Set());
  const intervalRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (localStorage.getItem(STORAGE_KEY) === 'true') setIsLiveEnabled(true);
  }, []);

  // Execute all registered refresh callbacks
  const executeRefreshCallbacks = useCallback(() => {
    refreshCallbacksRef.current.forEach(callback => {
      try {
        callback();
      } catch (error) {
        console.error('Error executing refresh callback:', error);
      }
    });
  }, []);

  // A page gone back to missed what happened meanwhile, with LIVE off too.
  const leftAt = useRef<number | null>(null);
  useEffect(() => {
    if (!isPageInFocus) {
      leftAt.current = Date.now();
    } else if (leftAt.current !== null) {
      if (Date.now() - leftAt.current >= SHORT_ABSENCE_MS) executeRefreshCallbacks();
      leftAt.current = null;
    }
  }, [isPageInFocus, executeRefreshCallbacks]);

  // Setup/cleanup the refresh interval
  useEffect(() => {
    // Clear existing interval
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }

    // Only set up interval if live is enabled, page is in focus, and configuration is complete
    if (isLiveEnabled && isPageInFocus && isFullyConfigured) {
      intervalRef.current = setInterval(executeRefreshCallbacks, LIVE_REFRESH_INTERVAL);
    }

    // Cleanup on unmount
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [isLiveEnabled, isPageInFocus, isFullyConfigured, executeRefreshCallbacks]);

  const toggleLive = useCallback(() => {
    setIsLiveEnabled(prev => {
      localStorage.setItem(STORAGE_KEY, String(!prev));
      return !prev;
    });
  }, []);

  const registerRefreshCallback = useCallback((callback: () => void) => {
    refreshCallbacksRef.current.add(callback);

    // Return cleanup function
    return () => {
      refreshCallbacksRef.current.delete(callback);
    };
  }, []);

  const contextValue = {
    isLiveEnabled,
    toggleLive,
    registerRefreshCallback,
    refreshNow: executeRefreshCallbacks,
  };

  return React.createElement(
    LiveRefreshContext.Provider,
    { value: contextValue },
    children
  );
}

export function useLiveRefresh() {
  const context = useContext(LiveRefreshContext);
  if (context === undefined) {
    throw new Error("useLiveRefresh must be used within a LiveRefreshProvider");
  }
  return context;
}
