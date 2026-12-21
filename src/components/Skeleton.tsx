import React from 'react';

/**
 * Laadvlakken. Er is er één per soort pagina, met dezelfde vorm als wat er
 * daarna verschijnt, zodat het laden overal hetzelfde oogt en er niets
 * verspringt:
 *
 * - SkeletonTable: een lijst, precies de tabel van Table, altijd 10 rijen
 * - SkeletonForm: een formulier, met titel links en veld rechts
 * - SkeletonDocument: een offerte of factuur op papier
 * - SkeletonCard: een overzicht, zoals btw, bank of jaarcijfers
 */

interface SkeletonProps {
  className?: string;
  width?: string | number;
  height?: string | number;
  style?: React.CSSProperties;
}

export function Skeleton({ className = '', width, height, style }: SkeletonProps) {
  return (
    <div
      className={`skeleton ${className}`}
      style={{
        width,
        height,
        ...style,
      }}
    />
  );
}

/** Rijen in een lijst; gelijk aan de standaard van een pagina in de lijst */
const LIST_ROWS = 10;

export function SkeletonTable({ rows = LIST_ROWS, columns = 5 }: { rows?: number; columns?: number }) {
  return (
    <div className="table-container">
      <table className="data-table">
        <thead>
          <tr>
            {Array.from({ length: columns }).map((_, i) => (
              <th key={i}>
                <Skeleton height="1rem" width="60%" />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: rows }).map((_, rowIndex) => (
            <tr key={rowIndex}>
              {Array.from({ length: columns }).map((_, colIndex) => (
                <td key={colIndex}>
                  <Skeleton height="1rem" />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SkeletonForm({ rows = 4 }: { rows?: number }) {
  return (
    <div className="block">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="row-section">
          <div className="information">
            <Skeleton height="1rem" width="40%" style={{ marginBottom: 'var(--space5)' }} />
            <Skeleton height="0.75rem" width="75%" />
          </div>
          <div>
            <Skeleton height="2.5rem" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Het papier van een offerte of factuur, zonder blok eromheen */
export function SkeletonDocument() {
  return (
    <>
      <Skeleton height="2rem" width="35%" style={{ marginBottom: 'var(--space30)' }} />
      <Skeleton height="1rem" width="55%" style={{ marginBottom: 'var(--space10)' }} />
      <Skeleton height="1rem" width="45%" style={{ marginBottom: 'var(--space30)' }} />
      <Skeleton height="12rem" style={{ marginBottom: 'var(--space20)' }} />
      <Skeleton height="1rem" width="30%" style={{ marginLeft: 'auto' }} />
    </>
  );
}

/** Een kop en een paar regels, zonder blok eromheen: voor in een blok dat er al staat */
export function SkeletonLines() {
  return (
    <>
      <Skeleton height="1.5rem" width="40%" style={{ marginBottom: 'var(--space15)' }} />
      <Skeleton height="1rem" style={{ marginBottom: 'var(--space10)' }} />
      <Skeleton height="1rem" style={{ marginBottom: 'var(--space10)' }} />
      <Skeleton height="1rem" width="80%" />
    </>
  );
}

export function SkeletonCard() {
  return (
    <div className="block">
      <SkeletonLines />
    </div>
  );
}
