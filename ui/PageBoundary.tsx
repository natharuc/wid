import { Component, type ReactNode } from 'react';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { Empty, Panel } from './parts';

// Keeps the navigation when a page cannot be shown, for example after an update of WID.
export class PageBoundary extends Component<
  { path: string; children: ReactNode },
  { failedPath?: string }
> {
  state: { failedPath?: string } = {};
  static getDerivedStateFromError() {
    return { failedPath: '' };
  }
  static getDerivedStateFromProps(
    { path }: { path: string },
    { failedPath }: { failedPath?: string },
  ) {
    if (failedPath === undefined) return null;
    if (failedPath === '') return { failedPath: path };
    return failedPath === path ? null : { failedPath: undefined };
  }
  render() {
    if (this.state.failedPath === undefined) return this.props.children;
    return (
      <Panel className="max-w-xl">
        <Empty icon={TriangleAlert} title="This page could not be shown">
          <button
            type="button"
            className="btn btn-sm mt-2"
            onClick={() => window.location.reload()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            Reload
          </button>
        </Empty>
      </Panel>
    );
  }
}
