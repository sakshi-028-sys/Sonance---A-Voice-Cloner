import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";

export function OfflineIndicator() {
  const [isOffline, setIsOffline] = useState(
    typeof navigator !== "undefined" ? !navigator.onLine : false
  );

  useEffect(() => {
    const goOnline = () => setIsOffline(false);
    const goOffline = () => setIsOffline(true);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  if (!isOffline) return null;

  return (
    <span
      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-amber-900 bg-amber-50 border border-amber-200 rounded-lg whitespace-nowrap shrink-0"
      title="Running offline from cached PWA shell and browser models"
    >
      <WifiOff className="w-3.5 h-3.5" />
      Offline
    </span>
  );
}
