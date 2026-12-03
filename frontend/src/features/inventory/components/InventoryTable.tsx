'use client';

import React from 'react';

export interface TableColumn<T> {
  key: string;
  label: string;
  render?: (row: T) => React.ReactNode;
}

export interface InventoryTableProps<T> {
  columns: TableColumn<T>[];
  data: T[];
  onRowClick?: (row: T) => void;
  onRowDoubleClick?: (row: T) => void;
  getRowClassName?: (row: T) => string;
  isLoading?: boolean;
}

/** Skeleton row placeholder */
const SkeletonRow = ({ cols }: { cols: number }) => (
  <tr className="border-b border-border animate-pulse">
    {Array.from({ length: cols }).map((_, i) => (
      <td key={i} className="px-3 py-2.5">
        <div className="h-3 bg-surface-hover rounded-full w-3/4" />
      </td>
    ))}
  </tr>
);

export function InventoryTable<T extends { id?: string }>({
  columns,
  data,
  onRowClick,
  onRowDoubleClick,
  getRowClassName,
  isLoading = false,
}: InventoryTableProps<T>) {
  return (
    <div className="w-full h-full overflow-auto bg-surface custom-scrollbar">
      <table className="w-full border-collapse text-base text-left whitespace-nowrap">

        {/* Header */}
        <thead className="sticky top-0 z-10 bg-surface-hover shadow-xs border-b border-border">
          <tr>
            {columns.map((col, index) => (
              <th
                key={col.key}
                scope="col"
                className={`px-3 py-2 text-sm font-extrabold text-text-muted uppercase tracking-wider border-r border-border last:border-r-0 ${
                  index === 0 ? 'border-l-0' : ''
                }`}
              >
                {col.label}
              </th>
            ))}
          </tr>
        </thead>

        <tbody>
          {isLoading ? (
            Array.from({ length: 8 }).map((_, i) => (
              <SkeletonRow key={`sk-${i}`} cols={columns.length} />
            ))
          ) : data.length === 0 ? (
            <tr>
              <td
                colSpan={columns.length}
                className="px-3 py-12 text-center text-text-muted border-b border-border"
              >
                <div className="flex flex-col items-center gap-2">
                  <span className="text-sm">No records found.</span>
                  <span className="text-xs text-text-muted/60">Try adjusting filters or adding new items.</span>
                </div>
              </td>
            </tr>
          ) : (
            data.map((row, rowIndex) => {
              const customRowClass = getRowClassName?.(row) || '';
              return (
              <tr
                key={row.id || rowIndex}
                onClick={() => onRowClick?.(row)}
                onDoubleClick={() => onRowDoubleClick?.(row)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    if (onRowDoubleClick) onRowDoubleClick(row);
                    else if (onRowClick) onRowClick(row);
                  }
                }}
                tabIndex={onRowClick || onRowDoubleClick ? 0 : undefined}
                role={onRowClick || onRowDoubleClick ? 'button' : undefined}
                className={`border-b border-border transition-colors group select-none ${
                  onRowClick || onRowDoubleClick
                    ? 'cursor-pointer hover:bg-primary/5 focus-visible:outline-none focus-visible:bg-primary/5'
                    : 'hover:bg-surface-hover'
                } ${customRowClass}`}
              >
                {columns.map((col, colIndex) => (
                  <td
                    key={`${row.id || rowIndex}-${col.key}`}
                    className={`px-3 py-1.5 font-extrabold border-r border-border last:border-r-0 ${
                      customRowClass ? '' : 'text-text-primary'
                    } ${
                      colIndex === 0 ? 'border-l-0' : ''
                    }`}
                  >
                    {col.render ? col.render(row) : (row as any)[col.key]}
                  </td>
                ))}
              </tr>
              );
            })
          )}
        </tbody>

      </table>
    </div>
  );
}
