import {
  BookOpen,
  Download,
  FileImage,
  FileKey,
  FileOutput,
  FilePlus2,
  Files,
  FolderOpen,
  GitCompareArrows,
  Hash,
  Info,
  Keyboard,
  LayoutGrid,
  Lock,
  Minimize2,
  Minus,
  Monitor,
  Moon,
  Plus,
  Printer,
  Redo2,
  Save,
  Presentation,
  Search,
  Sheet,
  ShieldCheck,
  Signature,
  Stamp,
  Sun,
  Undo2,
  X,
  ChevronDown,
  ClipboardList,
  CopyPlus,
  ScanText,
  FileText,
  History,
  Send,
  ListChecks,
  Cloud,
  RefreshCw,
  BadgeInfo,
  FileInput,
  Crop,
  Scissors,
  Layers,
  ListOrdered,
  FormInput,
  ScanSearch,
  Braces,
  TableProperties,
} from 'lucide-react';
import { actions, insertBlankPage, redo, setTheme, setTool, setZoom, undo, useStore, zoomStep, ZOOM_STEPS } from '../store';
import { closeDoc, combinePdfs, createPdfFromFiles, extractPages, insertPdfPages, newBlankDocument, openPdf, openRecent, printDocument, saveDocument } from '../lib/commands';
import { exportFormData, openFormData } from '../lib/formdata';
import { compareWith } from '../lib/compare';
import { openBatch } from '../lib/batch/job';
import { startCertSign } from '../lib/certflow';
import { openPrepare } from '../lib/prepare';
import { clearRecent, useRecent, visibleRecent } from '../lib/recent';
import { MOD } from '../lib/util';
import { detectFormFields } from '../lib/detect';
import { makeFieldsFillable } from '../lib/forms';
import { recognizeText, useOcr } from '../lib/ocr';
import { canSaveInPlace } from '../lib/files';
import { isDesktop } from '../lib/native';
import { checkForUpdates } from '../lib/updates';
import { IconButton, MenuButton, Popover, usePopover, type MenuItem } from './ui';
import { UpdateButton } from './UpdateDialogs';
import { summarize } from './CommentsPanel';
import { setZoomAnchor } from './Viewer';
import { BrandMark } from './BrandMark';

const I = 16;

export function Header() {
  const hasDoc = useStore((s) => s.pages.length > 0);
  const fileName = useStore((s) => s.fileName);
  const dirty = useStore((s) => s.dirty);
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const theme = useStore((s) => s.theme);
  const set = actions.set;

  const fileItems = (): MenuItem[] => [
    { label: 'Open…', icon: <FolderOpen size={I} />, shortcut: `${MOD}+O`, onClick: openPdf },
    { label: 'Combine files…', icon: <Files size={I} />, onClick: combinePdfs },
    { label: 'Create PDF from files…', icon: <FileInput size={I} />, onClick: createPdfFromFiles },
    { label: 'New blank document', icon: <FilePlus2 size={I} />, onClick: newBlankDocument },
    { label: 'Signature requests…', icon: <ListChecks size={I} />, onClick: () => set({ dialog: { kind: 'requests' } }) },
    { label: 'Signing services…', icon: <Cloud size={I} />, onClick: () => set({ dialog: { kind: 'services' } }) },
    ...recentItems(),
    { separator: true },
    { label: 'Save', icon: <Save size={I} />, shortcut: `${MOD}+S`, disabled: !hasDoc, onClick: () => saveDocument() },
    { label: 'Save as…', icon: <Download size={I} />, shortcut: `${MOD}+Shift+S`, disabled: !hasDoc, onClick: () => saveDocument({ saveAs: true }) },
    { label: 'Save with options…', icon: <Lock size={I} />, disabled: !hasDoc, onClick: () => set({ dialog: { kind: 'save', saveAs: true } }) },
    { label: 'Reduce file size…', icon: <Minimize2 size={I} />, disabled: !hasDoc, onClick: () => set({ dialog: { kind: 'save', saveAs: true, reduce: true } }) },
    { separator: true },
    { label: 'Export to Word…', icon: <FileText size={I} />, disabled: !hasDoc, onClick: () => set({ dialog: { kind: 'exportOffice', format: 'docx' } }) },
    { label: 'Export to Excel…', icon: <Sheet size={I} />, disabled: !hasDoc, onClick: () => set({ dialog: { kind: 'exportOffice', format: 'xlsx' } }) },
    { label: 'Export to PowerPoint…', icon: <Presentation size={I} />, disabled: !hasDoc, onClick: () => set({ dialog: { kind: 'exportOffice', format: 'pptx' } }) },
    { label: 'Export pages as images…', icon: <FileImage size={I} />, disabled: !hasDoc, onClick: () => set({ dialog: { kind: 'exportImages' } }) },
    { label: 'Print…', icon: <Printer size={I} />, shortcut: `${MOD}+P`, disabled: !hasDoc, onClick: printDocument },
    { separator: true },
    { label: 'Document properties…', icon: <Info size={I} />, disabled: !hasDoc, onClick: () => set({ dialog: { kind: 'properties' } }) },
    { label: 'Close tab', icon: <X size={I} />, shortcut: `${MOD}+W`, disabled: !hasDoc, onClick: closeDoc },
    { separator: true },
    ...(isDesktop ? [{ label: 'Check for updates…', icon: <RefreshCw size={I} />, onClick: () => void checkForUpdates() }] : []),
    { label: 'About Folio', icon: <BadgeInfo size={I} />, onClick: () => set({ dialog: { kind: 'about' } }) },
  ];

  const toolItems = (): MenuItem[] => {
    const s = actions.get();
    return [
      { heading: 'Pages' },
      { label: 'Organize pages', icon: <LayoutGrid size={I} />, onClick: () => set({ organize: true }) },
      { label: 'Insert blank page', icon: <CopyPlus size={I} />, onClick: () => insertBlankPage(s.currentPage + 1) },
      { label: 'Insert pages from file…', icon: <FilePlus2 size={I} />, onClick: () => insertPdfPages() },
      { label: 'Crop pages', icon: <Crop size={I} />, shortcut: 'C', onClick: () => setTool('crop') },
      { label: 'Split document…', icon: <Scissors size={I} />, onClick: () => set({ dialog: { kind: 'split' } }) },
      {
        label: 'Extract current page…',
        icon: <FileOutput size={I} />,
        onClick: () => extractPages(s.pageSelection.length ? s.pageSelection : [s.pages[s.currentPage].id]),
      },
      { separator: true },
      { heading: 'Scan & OCR' },
      { label: 'Recognize text', icon: <ScanText size={I} />, disabled: !!useOcr.getState().job, onClick: () => void recognizeText() },
      { heading: 'Forms' },
      { label: 'Detect form fields', icon: <ScanSearch size={I} />, onClick: () => void detectFormFields() },
      { label: 'Make fields fillable', icon: <FormInput size={I} />, disabled: !s.objects.some((o) => o.type === 'field'), onClick: () => void makeFieldsFillable() },
      { label: 'Fill from CSV or JSON…', icon: <TableProperties size={I} />, onClick: () => void openFormData() },
      { label: 'Export form data as CSV', icon: <Sheet size={I} />, onClick: () => void exportFormData('csv') },
      { label: 'Export form data as JSON', icon: <Braces size={I} />, onClick: () => void exportFormData('json') },
      { heading: 'Review' },
      { label: 'Compare with…', icon: <GitCompareArrows size={I} />, onClick: () => void compareWith() },
      { label: 'Comment summary', icon: <ClipboardList size={I} />, onClick: summarize },
      { separator: true },
      { heading: 'Stamp & sign' },
      { label: 'Fill & sign…', icon: <Signature size={I} />, onClick: () => set({ dialog: { kind: 'signature' } }) },
      { label: 'Request signatures…', icon: <Send size={I} />, onClick: () => void openPrepare() },
      { label: 'Sign with certificate…', icon: <FileKey size={I} />, onClick: startCertSign },
      { label: 'Signatures…', icon: <ShieldCheck size={I} />, onClick: () => set({ dialog: { kind: 'signatures' } }) },
      { label: 'Watermark…', icon: <Stamp size={I} />, onClick: () => set({ dialog: { kind: 'watermark' } }) },
      { label: 'Page numbers & header/footer…', icon: <Hash size={I} />, onClick: () => set({ dialog: { kind: 'pageNumbers' } }) },
      { label: 'Bates numbering…', icon: <ListOrdered size={I} />, onClick: () => set({ dialog: { kind: 'bates' } }) },
      { separator: true },
      { label: 'Batch actions…', icon: <Layers size={I} />, onClick: () => openBatch() },
      { separator: true },
      { label: 'Keyboard shortcuts', icon: <Keyboard size={I} />, shortcut: '?', onClick: () => set({ dialog: { kind: 'shortcuts' } }) },
    ];
  };

  const nextTheme = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';

  return (
    <header className="header">
      <div className="header-left">
        <div className="brand" aria-label="Folio">
          <BrandMark size={22} />
          <span>Folio</span>
        </div>
        <MenuButton label="File" items={fileItems} className="ghost" />
        {hasDoc && <MenuButton label="Tools" items={toolItems} className="ghost" />}
      </div>

      <div className="header-center">
        {hasDoc && (
          <div className="doc-title" title={fileName}>
            <BookOpen size={15} />
            <span className="doc-name">{fileName}</span>
            {dirty && <span className="dirty-dot" aria-label="Unsaved changes" data-tip="Unsaved changes" />}
          </div>
        )}
      </div>

      <div className="header-right">
        {hasDoc && (
          <>
            <IconButton tip="Undo" shortcut={`${MOD}+Z`} disabled={!canUndo} onClick={undo}>
              <Undo2 size={17} />
            </IconButton>
            <IconButton tip="Redo" shortcut={`${MOD}+Shift+Z`} disabled={!canRedo} onClick={redo}>
              <Redo2 size={17} />
            </IconButton>
            <span className="toolbar-sep" />
            <ZoomControl />
            <span className="toolbar-sep" />
            <IconButton
              tip="Search"
              shortcut={`${MOD}+F`}
              onClick={() => {
                set({ sidebar: 'search' });
                setTimeout(() => document.querySelector<HTMLInputElement>('.search-input')?.focus(), 0);
              }}
            >
              <Search size={17} />
            </IconButton>
          </>
        )}
        <UpdateButton />
        <IconButton tip={`Theme: ${theme}`} onClick={() => setTheme(nextTheme)}>
          {theme === 'dark' ? <Moon size={17} /> : theme === 'light' ? <Sun size={17} /> : <Monitor size={17} />}
        </IconButton>
        {hasDoc && (
          <button type="button" className="btn btn-primary save-btn" onClick={() => saveDocument()} data-tip={canSaveInPlace ? `Save  ·  ${MOD}+S` : `Download  ·  ${MOD}+S`}>
            <Save size={16} />
            <span>Save</span>
          </button>
        )}
      </div>
    </header>
  );
}

/** The File menu's recent files: the latest few, then a way to clear the list. */
function recentItems(): MenuItem[] {
  const items = visibleRecent(useRecent.getState().items).slice(0, 8);
  if (!items.length) return [];
  return [
    { separator: true },
    { heading: 'Recent' },
    ...items.map((it) => ({ label: it.name, icon: <FileText size={I} />, onClick: () => void openRecent(it) })),
    { label: 'Clear recent files', icon: <History size={I} />, onClick: () => void clearRecent() },
  ];
}

function ZoomControl() {
  const zoom = useStore((s) => s.zoom);
  const fit = useStore((s) => s.fit);
  const p = usePopover();
  const center = () => {
    const v = document.querySelector('.viewer');
    if (v) {
      const r = v.getBoundingClientRect();
      setZoomAnchor(r.left + r.width / 2, r.top + r.height / 2);
    }
  };
  return (
    <div className="zoom-control">
      <IconButton
        tip="Zoom out"
        shortcut={`${MOD}+−`}
        onClick={() => {
          center();
          zoomStep(-1);
        }}
      >
        <Minus size={16} />
      </IconButton>
      <button ref={p.anchor} type="button" className="zoom-value" onClick={p.toggle} data-tip={!p.open ? 'Zoom' : undefined}>
        {Math.round(zoom * 100)}%
        <ChevronDown size={12} className="caret" />
      </button>
      <IconButton
        tip="Zoom in"
        shortcut={`${MOD}++`}
        onClick={() => {
          center();
          zoomStep(1);
        }}
      >
        <Plus size={16} />
      </IconButton>
      <Popover anchor={p.anchor} open={p.open} onClose={p.close} align="center">
        <div className="menu">
          <button type="button" className="menu-item" onClick={() => (actions.set({ fit: 'width' }), p.close())}>
            <span className="menu-icon">{fit === 'width' ? '✓' : ''}</span>
            <span className="menu-label">Fit width</span>
            <span className="menu-shortcut">{MOD}+1</span>
          </button>
          <button type="button" className="menu-item" onClick={() => (actions.set({ fit: 'page' }), p.close())}>
            <span className="menu-icon">{fit === 'page' ? '✓' : ''}</span>
            <span className="menu-label">Fit page</span>
            <span className="menu-shortcut">{MOD}+2</span>
          </button>
          <div className="menu-sep" />
          {ZOOM_STEPS.filter((z) => z >= 0.5 && z <= 4).map((z) => (
            <button
              key={z}
              type="button"
              className="menu-item"
              onClick={() => {
                center();
                setZoom(z);
                p.close();
              }}
            >
              <span className="menu-icon">{!fit && Math.abs(zoom - z) < 0.001 ? '✓' : ''}</span>
              <span className="menu-label">{Math.round(z * 100)}%</span>
              {z === 1 && <span className="menu-shortcut">{MOD}+0</span>}
            </button>
          ))}
        </div>
      </Popover>
    </div>
  );
}
