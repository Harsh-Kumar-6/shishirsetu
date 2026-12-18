import { Component, type ReactNode } from 'react';

/** One broken screen must never blank the whole app (the header and other tabs keep working). */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  componentDidCatch(error: Error) {
    console.error('Screen crashed', error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="border-l-2 border-crit px-4 py-3">
        <p className="font-semibold text-crit">This screen hit an error.</p>
        <p className="mt-1 text-[13px] text-ink-2">Nothing was lost; every change is saved on the server.</p>
        <button className="mt-3 text-[13px] font-semibold text-action underline underline-offset-4" onClick={() => this.setState({ error: null })}>
          Reload this screen
        </button>
      </div>
    );
  }
}
