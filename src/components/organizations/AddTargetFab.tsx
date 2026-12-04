import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Building2, Plus, UserRoundPlus, X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface AddTargetFabProps {
  onAddOrganization: () => void;
  onWatchUser: () => void;
  /** The noun used in the organization entry, which follows the source type. */
  orgNoun?: string;
}

const OPEN_DELAY_MS = 120;
const CLOSE_DELAY_MS = 250;

/**
 * The floating add button on the "Users & Organizations" page. It opens a
 * small menu instead of a dialog, since there are two things to add: an
 * organization to import, or a public account to watch. Hovering is enough to
 * open the menu, and the plus morphs into a cross while it does.
 */
export function AddTargetFab({
  onAddOrganization,
  onWatchUser,
  orgNoun = "organization",
}: AddTargetFabProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Only a hover open closes again on leave, so a click or Enter keeps the menu.
  const openedByHover = useRef(false);

  const clearTimer = () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  // Touch and pen keep the plain tap behaviour, hover only works with a mouse.
  const isMouse = (event: ReactPointerEvent) => event.pointerType === "mouse";

  const handleEnter = (event: ReactPointerEvent) => {
    if (!isMouse(event)) return;
    clearTimer();
    setIsHovered(true);
    timer.current = setTimeout(() => {
      timer.current = null;
      openedByHover.current = true;
      setIsOpen(true);
    }, OPEN_DELAY_MS);
  };

  const handleLeave = (event: ReactPointerEvent) => {
    if (!isMouse(event)) return;
    clearTimer();
    if (!openedByHover.current) return;
    // The delay covers the gap between the button and the menu above it.
    timer.current = setTimeout(() => {
      timer.current = null;
      setIsOpen(false);
    }, CLOSE_DELAY_MS);
  };

  const isMorphed = isHovered || isOpen;

  // Radix honours onOpenAutoFocus at runtime but leaves it out of the content
  // prop types, so it goes in through a spread. Hovering must not take the
  // caret away from a field elsewhere.
  const contentProps = {
    onOpenAutoFocus: (event: Event) => {
      if (openedByHover.current) event.preventDefault();
    },
  };

  return (
    <DropdownMenu
      modal={false}
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          openedByHover.current = false;
          clearTimer();
        }
        setIsOpen(open);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          aria-label="Add an organization or a user"
          title="Add"
          className="fixed bottom-4 right-4 sm:bottom-6 sm:right-6 rounded-full h-12 w-12 shadow-lg p-0 z-10"
          onPointerEnter={handleEnter}
          onPointerLeave={(event) => {
            setIsHovered(false);
            handleLeave(event);
          }}
        >
          <span className="relative flex h-6 w-6 items-center justify-center" aria-hidden="true">
            <Plus
              className={cn(
                "absolute h-6 w-6 transition-all duration-300 ease-out",
                isMorphed ? "rotate-90 scale-0 opacity-0" : "rotate-0 scale-100 opacity-100",
              )}
            />
            <X
              className={cn(
                "absolute h-6 w-6 transition-all duration-300 ease-out",
                isMorphed ? "rotate-0 scale-100 opacity-100" : "-rotate-90 scale-0 opacity-0",
              )}
            />
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="end"
        sideOffset={12}
        className="w-56"
        onPointerEnter={clearTimer}
        onPointerLeave={handleLeave}
        {...contentProps}
      >
        <DropdownMenuItem onClick={onAddOrganization}>
          <Building2 className="h-4 w-4 mr-2" />
          {`Add ${orgNoun}`}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onWatchUser}>
          <UserRoundPlus className="h-4 w-4 mr-2" />
          Add user
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
