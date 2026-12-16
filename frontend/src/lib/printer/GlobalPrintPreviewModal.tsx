'use client';
import React, { useRef } from 'react';
import { usePrintStore } from './print.store';
import { X, Printer } from 'lucide-react';

export const GlobalPrintPreviewModal: React.FC = () => {
  const { currentPayload, isPreviewOpen, closePreview } = usePrintStore();
  const printIframeRef = useRef<HTMLIFrameElement>(null);

  const handlePrint = () => {
    if (printIframeRef.current?.contentWindow) {
      const win = printIframeRef.current.contentWindow;
      win.focus();
      win.print();
    }
  };

  React.useEffect(() => {
    if (isPreviewOpen && currentPayload && printIframeRef.current) {
      const iframe = printIframeRef.current;
      const doc = iframe.contentWindow?.document;
      
      if (doc) {
        doc.open();
        doc.write(`
          <!DOCTYPE html>
          <html>
            <head>
              <meta charset="utf-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1.0" />
              <style>
                body { margin: 0; padding: 0; box-sizing: border-box; background: #fff; }
                * { box-sizing: border-box; }
              </style>
            </head>
            <body>
              ${currentPayload.html}
            </body>
          </html>
        `);
        doc.close();

        // Listen for afterprint so when Chrome's print dialog finishes or is cancelled,
        // the preview modal automatically closes without requiring a second click.
        const handleAfterPrint = () => {
          closePreview();
        };

        const win = iframe.contentWindow;
        if (win) {
          win.addEventListener('afterprint', handleAfterPrint);
          (win as any).onafterprint = handleAfterPrint;
        }
        window.addEventListener('afterprint', handleAfterPrint);

        // Automatically trigger print dialog so cashier doesn't have to click twice
        const printTimer = setTimeout(() => {
          if (iframe.contentWindow) {
            iframe.contentWindow.focus();
            iframe.contentWindow.print();
          }
        }, 300);

        return () => {
          clearTimeout(printTimer);
          if (win) {
            win.removeEventListener('afterprint', handleAfterPrint);
            (win as any).onafterprint = null;
          }
          window.removeEventListener('afterprint', handleAfterPrint);
        };
      }
    }
  }, [isPreviewOpen, currentPayload, closePreview]);

  if (!isPreviewOpen || !currentPayload) return null;

  const resolvedPaperSize = currentPayload.paperSize ?? '80mm';
  const isA4 = resolvedPaperSize === 'A4';
  const isA4Landscape = isA4 && currentPayload.orientation === 'landscape';
  const modalMaxWidthClass = isA4Landscape
    ? 'max-w-[95vw] xl:max-w-6xl'
    : isA4
      ? 'max-w-[95vw] lg:max-w-4xl'
      : 'max-w-lg';
  const iframeSizeClass = isA4Landscape
    ? 'w-[1123px] min-h-[794px] shrink-0'
    : resolvedPaperSize === 'A4'
      ? 'w-[794px] min-h-[600px] shrink-0'
      : resolvedPaperSize === '58mm'
        ? 'w-[220px] min-h-[480px]'
        : 'w-[320px] min-h-[480px]';

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-200">
      <div className={`bg-surface border border-border rounded-2xl shadow-2xl w-full ${modalMaxWidthClass} flex flex-col max-h-[92vh] overflow-hidden`}>
        {/* Modal Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border bg-surface-hover/50">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
              <Printer className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-bold text-text-primary text-base leading-tight">
                {currentPayload.title || 'Print Preview'}
              </h3>
              <p className="text-xs text-text-muted">
                {isA4 ? 'Review A4 document before printing' : 'Review receipt before sending to printer'}
              </p>
            </div>
          </div>
          <button
            onClick={closePreview}
            className="p-1.5 text-text-muted hover:text-text-primary hover:bg-surface-hover rounded-lg transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body / Visible Document Preview */}
        <div className={`flex-1 overflow-auto p-4 bg-neutral-100 dark:bg-neutral-900 flex ${isA4 ? 'justify-start lg:justify-center' : 'justify-center'}`}>
          <iframe
            ref={printIframeRef}
            title={isA4 ? 'A4 Document Preview' : 'Receipt Preview'}
            className={`${iframeSizeClass} bg-white shadow-md border border-neutral-200 rounded-sm`}
          />
        </div>

        {/* Modal Footer / Confirm Action */}
        <div className="flex items-center justify-end gap-3 px-5 py-4 border-t border-border bg-surface">
          <button
            type="button"
            onClick={closePreview}
            className="px-4 py-2 text-sm font-semibold text-text-secondary hover:bg-surface-hover rounded-xl transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handlePrint}
            className="flex items-center gap-2 px-6 py-2.5 bg-primary hover:bg-primary-hover text-white text-sm font-bold rounded-xl shadow-md hover:shadow-lg transition-all"
          >
            <Printer className="w-4 h-4" />
            {isA4 ? 'Print Document' : 'Print to BIXOLON'}
          </button>
        </div>
      </div>
    </div>
  );
};
