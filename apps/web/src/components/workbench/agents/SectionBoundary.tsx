import { Component, type ReactNode } from "react";

import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";

/**
 * Keeps one part of the Agents tab from taking the rest down: if a section throws while
 * rendering, it alone shows what failed and a Try again button. Each section that reads its own
 * query sits in one of these, so a broken feed never hides Needs you.
 */
export class SectionBoundary extends Component<
  { readonly label: string; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" data-wb-error="" data-wb-d2-section-error="">
        <span>{this.props.label} could not be shown.</span>
        <Button size="sm" variant="outline" onClick={() => this.setState({ failed: false })}>
          Try Again
        </Button>
      </div>
    );
  }
}

/**
 * The loading, error and empty states every Director 2.0 section shares. Loading shows skeleton
 * rows; the CSS holds them back for 300 ms so a fast answer never flashes one.
 */
export function SectionState({
  loading,
  error,
  onRetry,
  what,
  rows = 2,
}: {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  /** For example "the board". */
  what: string;
  rows?: number;
}) {
  if (error)
    return (
      <div role="alert" data-wb-error="">
        Could not load {what}. {error}{" "}
        <Button size="sm" variant="outline" onClick={onRetry}>
          Try Again
        </Button>
      </div>
    );
  if (loading)
    return (
      <div data-wb-d2-skeleton="" role="status" aria-label={`Loading ${what}`}>
        {Array.from({ length: rows }, (_, index) => (
          <Skeleton key={index} shape="card" className="h-14 w-full" />
        ))}
      </div>
    );
  return null;
}
