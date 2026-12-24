import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, File, Folder, LocateFixed, Map as MapIcon, Search, X } from 'lucide-react';
import type { Graph3dNode } from '../graph-3d.ts';
import { workspaceMapLayouts as layoutOptions, type MapLayout } from '../map-layouts.ts';
import { findMapEntries } from '../map-navigator.ts';
import { breadcrumbs } from '../repository-tree.ts';
import '../map-navigator.css';
import '../map-layout-controls.css';

export function MapNavigator({ nodes, available, folder, onFolder, onFile, layout, onLayout, onReframe, closePeers, open, onOpen }: {
  nodes: readonly Graph3dNode[]; available: ReadonlySet<string>; folder: string;
  onFolder: (folder: string) => void; onFile: (path: string) => void;
  layout: MapLayout; onLayout: (layout: MapLayout) => void;
  onReframe: () => void; closePeers: () => void; open: boolean; onOpen: (open: boolean) => void;
}) {
  const current = layoutOptions.find(option => option.id === layout) ?? layoutOptions[0];
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(24);
  const input = useRef<HTMLInputElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDialogElement>(null);
  const id = useId();
  const { rows, total } = useMemo(() => findMapEntries(nodes, available, folder, query, limit), [nodes, available, folder, query, limit]);
  const close = () => {
    // A modal makes its trigger inert. Leave the top layer before restoring keyboard focus.
    surface.current?.close(); onOpen(false); trigger.current?.focus();
  };
  const move = (path: string) => { onFolder(path); setQuery(''); setLimit(24); input.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    const panel = surface.current;
    // On a short phone canvas use the viewport's native top layer; the dock cannot clip it.
    if (panel && !panel.open) {
      if (window.matchMedia('(max-width: 550px)').matches) panel.showModal();
      else panel.show();
    }
    input.current?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) onOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, onOpen]);
  return <div className="map-nav" ref={root} onKeyDown={event => {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <button type="button" ref={trigger} aria-expanded={open} aria-controls={id} className="map-nav-trigger"
      aria-label={'Explore map: ' + current.short} aria-description={'Current layout: ' + current.label} title={current.label + ': change layout or find a file'} onClick={() => { closePeers(); onOpen(!open); }}>
      <MapIcon className="map-layout-icon" size={17} aria-hidden="true" /><span className="map-layout-current">{current.short}</span><ChevronDown size={13} aria-hidden="true" />
    </button>
    {open && <dialog ref={surface} id={id} className="map-nav-panel" aria-label="Explore visible map" onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
      }}>
      <div className="map-nav-head"><strong>Explore map</strong><button type="button" aria-label="Close map explorer" onClick={close}><X size={14} /></button></div>
      <div className="map-layout" role="group" aria-label="Map layout">
        <span className="map-layout-label">Layout</span>
        <div className="map-layout-options">
          {layoutOptions.map(option => <button key={option.id} type="button" aria-pressed={layout === option.id}
            onClick={() => onLayout(option.id)}>{option.label}</button>)}
        </div>
        <p className="map-nav-hint">{current.hint}</p>
      </div>
      <nav aria-label="Map folder path" className="map-nav-crumbs">{breadcrumbs('Repository', folder).map((crumb, index, all) => <span key={crumb.path}>
        {index > 0 && <ChevronRight size={12} aria-hidden="true" />}<button type="button" aria-current={index === all.length - 1 ? 'location' : undefined} onClick={() => move(crumb.path)}>{crumb.label}</button>
      </span>)}</nav>
      <label className="map-nav-search"><Search size={15} aria-hidden="true" /><input ref={input} value={query} aria-label="Find visible files or folders"
        placeholder="Find a mapped file or folder" onChange={event => { setQuery(event.target.value); setLimit(24); }} /></label>
      <p className="map-nav-count" role="status">{total ? rows.length === total ? total + (total === 1 ? ' result' : ' results') : rows.length + ' of ' + total + ' results' : 'No matches'} in this map view</p>
      <ul className="map-nav-results">{rows.map(node => <li key={node.id}>
        <button type="button" aria-label={(node.kind === 'directory' ? 'Focus folder ' : 'Inspect file ') + node.path} onClick={() => {
          if (node.kind === 'directory') move(node.path);
          else { onFile(node.path); close(); }
        }}>{node.kind === 'directory' ? <Folder size={14} aria-hidden="true" /> : <File size={14} aria-hidden="true" />}
          <span>{query ? node.path : node.label}</span>{node.kind === 'directory' && <ChevronRight size={12} aria-hidden="true" />}
        </button>
      </li>)}
      {rows.length < total && <li><button type="button" onClick={() => setLimit(value => value + 24)}>Show more results</button></li>}</ul>
      <button type="button" className="map-nav-fit" onClick={() => { onReframe(); close(); }}><LocateFixed size={14} />Fit current view</button>
    </dialog>}
  </div>;
}
