import React from 'react';

export interface ErrorBoundaryProps {
    children: React.ReactNode;
    scope?: string;
    description?: string;
}

interface ErrorBoundaryState {
    hasError: boolean;
    error: Error | null;
}

const IconAlertCircle = (props: React.SVGProps<SVGSVGElement>) => (
    <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...props}
        className={`w-12 h-12 ${props.className || ''}`}
    >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
);

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
    constructor(props: ErrorBoundaryProps) {
        super(props);
        this.state = { hasError: false, error: null };
    }

    static getDerivedStateFromError(error: Error): ErrorBoundaryState {
        return { hasError: true, error };
    }

    componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
        const prefix = this.props.scope ? `[${this.props.scope}]` : '[ErrorBoundary]';
        console.error(`${prefix} Error caught by boundary:`, error, errorInfo);
    }

    handleReset = () => {
        this.setState({ hasError: false, error: null });
    };

    render() {
        if (this.state.hasError) {
            const isDev = Boolean((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV);
            return (
                <div className="flex flex-col items-center justify-center h-full p-8 text-center">
                    <IconAlertCircle className="text-[var(--color-danger)] mb-4" />

                    <h2 className="text-[17px] font-medium text-[var(--color-text-primary)] mb-2">
                        Something went wrong
                    </h2>

                    <p className="text-[var(--color-text-secondary)] mb-6 max-w-md">
                        {this.props.description ?? 'An unexpected error occurred. Please try again.'}
                    </p>

                    {isDev && this.state.error && (
                        <details className="mb-6 text-left max-w-2xl w-full">
                            <summary className="cursor-pointer text-sm text-[var(--color-text-tertiary)] hover:text-[var(--color-text-secondary)] mb-2">
                                Error Details (Development Only)
                            </summary>
                            <pre className="text-xs text-[var(--color-danger)] bg-[var(--color-bg-elevated)] p-4 rounded-lg overflow-auto max-h-48 border border-[var(--mat-border)]">
                                {this.state.error.toString()}
                                {this.state.error.stack && `\n\n${this.state.error.stack}`}
                            </pre>
                        </details>
                    )}

                    <button
                        onClick={this.handleReset}
                        className="px-6 py-2 bg-[var(--color-accent)] text-white rounded-full font-medium hover:bg-[var(--color-accent)]/90 transition-all active:scale-95"
                    >
                        Try Again
                    </button>
                </div>
            );
        }

        return this.props.children;
    }
}
