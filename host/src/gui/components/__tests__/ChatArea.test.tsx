import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ChatArea } from '../ChatArea.js';
import type { DisplayMessage } from '../../../types.js';

vi.mock('../Icons', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../Icons')>();
    return {
        ...actual,
        IconNewChat: () => <div data-testid="icon-new-chat" />,
    };
});

// Mock scrollIntoView
window.HTMLElement.prototype.scrollIntoView = vi.fn();

describe('ChatArea Component', () => {
    const mockMessages: DisplayMessage[] = [
        { id: '1', role: 'user', content: 'Hello', timestamp: 1000 },
        { id: '2', role: 'assistant', content: 'Hi there', timestamp: 2000 }
    ];

    const defaultProps = {
        messages: mockMessages,
        agentThinking: '',
        agentReasoning: '',
        onSendMessage: vi.fn()
    };

    it('renders messages', () => {
        render(<ChatArea {...defaultProps} />);
        expect(screen.getByText('Hello')).toBeInTheDocument();
        expect(screen.getByText('Hi there')).toBeInTheDocument();
    });

    it('renders agent thinking', () => {
        render(<ChatArea {...defaultProps} agentThinking="Thinking..." />);
        expect(screen.getByText('Thinking...')).toBeInTheDocument();
    });

    it('handles send message', () => {
        render(<ChatArea {...defaultProps} />);
        const input = screen.getByPlaceholderText('Message the agent…');
        fireEvent.change(input, { target: { value: 'New Message' } });
        fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
        expect(defaultProps.onSendMessage).toHaveBeenCalledWith('New Message', []);
    });

    it('handles empty state', () => {
        render(<ChatArea {...defaultProps} messages={[]} />);
        expect(screen.getByText('System Online')).toBeInTheDocument();
    });

    it('blocks and unblocks existing pending image/PDF attachment drafts when model capabilities change', async () => {
        const onSendMessage = vi.fn();
        const ui = render(
            <ChatArea
                {...defaultProps}
                onSendMessage={onSendMessage}
                selectedModelSupportsImage={true}
                selectedModelSupportsPdf={true}
            />
        );
        const input = screen.getByPlaceholderText('Message the agent…');
        const imageFile = new File(['png-bytes'], 'diagram.png', { type: 'image/png' });
        const pdfFile = new File(['pdf-bytes'], 'spec.pdf', { type: 'application/pdf' });

        fireEvent.paste(input, { clipboardData: { files: [imageFile, pdfFile] } });
        await waitFor(() => expect(screen.getByAltText('diagram.png')).toBeInTheDocument());
        expect(screen.getByText('spec.pdf')).toBeInTheDocument();

        const sendButton = screen.getByRole('button', { name: 'Send message' });
        expect(sendButton).toBeEnabled();

        // Switch to text-only model while draft attachments exist -> blocks send with image warning
        ui.rerender(
            <ChatArea
                {...defaultProps}
                onSendMessage={onSendMessage}
                selectedModelSupportsImage={false}
                selectedModelSupportsPdf={false}
            />
        );
        expect(sendButton).toBeDisabled();
        expect(screen.getByText(/does not support image input/i)).toBeInTheDocument();

        // Switch to vision-only model -> still blocks because PDF draft is attached
        ui.rerender(
            <ChatArea
                {...defaultProps}
                onSendMessage={onSendMessage}
                selectedModelSupportsImage={true}
                selectedModelSupportsPdf={false}
            />
        );
        expect(sendButton).toBeDisabled();
        expect(screen.getByText(/does not support PDF input/i)).toBeInTheDocument();

        // Switch back to multimodal/unknown-capability model -> unblocks and sends existing draft
        ui.rerender(
            <ChatArea
                {...defaultProps}
                onSendMessage={onSendMessage}
                selectedModelSupportsImage={true}
                selectedModelSupportsPdf={true}
            />
        );
        expect(sendButton).toBeEnabled();
        fireEvent.click(sendButton);
        expect(onSendMessage).toHaveBeenCalledTimes(1);
        expect(onSendMessage.mock.calls[0][1]).toHaveLength(2);
    });
});
