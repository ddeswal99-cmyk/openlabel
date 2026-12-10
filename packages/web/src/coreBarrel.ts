/**
 * Web-only barrel for `@openlabel/core` (see the alias in vite.config.ts).
 *
 * The package index also re-exports the SVG renderer, which statically imports the ~940 kB
 * bwip-js barcode engine — so importing the index anywhere forced that engine into the
 * initial load. This barrel re-exports everything the designer needs EXCEPT the renderer,
 * straight from the individual core modules. The renderer itself is loaded lazily by the
 * canvas (directly from the real core entry) once the shell has painted.
 */
export { assertDocument, parseDocument, sampleLabel, validateDocument, recordFromForm, MAX_DIMENSION_MM, MAX_GRID } from '../../core/dist/document.js';
export { TEMPLATE_LIBRARY, contextFor, effectiveObjects, isObjectVisible } from '../../core/dist/templates.js';
export { newId } from '../../core/dist/id.js';
export { toMm, sheetGrid, mediaSensing } from '../../core/dist/units.js';
export { SHAPE_KINDS, SYMBOL_LIBRARY, getSymbol, listSymbols } from '../../core/dist/shapes.js';
export { SYMBOLOGIES, validateBarcodeData } from '../../core/dist/symbologies.js';
export { STOCK_PRESETS, applyStock } from '../../core/dist/stock.js';
export { emptyDocument } from '../../core/dist/types.js';
export { defaultValues, validateForm } from '../../core/dist/forms.js';
export { lastStableReading } from '../../core/dist/scale.js';
export { encodeBMP, encodePBM, encodeTIFF, printerBytes, rotateBitmap1, toBitmap1 } from '../../core/dist/encoders.js';
export { bitmapCacheKey, ditherBitmapFor, needsBitmapFor, textAsBitmap, printerLanguageGaps, toEPL, toTSPL, toTSPL2, toZPL, undrawableReason, unknownObjectTypes } from '../../core/dist/printer-languages.js';
// Plugin registries: the same module instances the lazily loaded renderer reads.
export {
  ensurePluginsFor, getObjectType, getPrintTransport, isBuiltinObjectType, isKnownObjectType, listObjectTypes, loadedPluginVersion, missingPlugins,
  objectTypeDefaults, onRegistryChange, pluginIdOf, registeredTransports, registryChanged, registryVersion, setPluginLoader, syncRequires,
} from '../../core/dist/registry.js';
export { CorePluginHost, corePluginData } from '../../core/dist/plugin-host.js';
export { columnSpans, columnWeights, resolveTableCell, rowSpans, rowWeights, tableCellKey } from '../../core/dist/table.js';
export { PRINTER_FONTS, printerFontFor, canvasFontFamily } from '../../core/dist/printer-fonts.js';

export type {
  BarcodeObject, Bitmap1, DataSource, FormDef, FormField, FormValues, ImageObject, InterpolateContext,
  LabelDocument, LabelObject, MediaType, ObjectRule, RenderFormat, RenderOptions, ShapeKind, ShapeObject, Side,
  StockPreset, SymbolObject, TableObject, TableCellStyle, ResolvedTableCell, Align, VAlign, PrinterFontDef, TextObject, Unit, PropertySchema, RegisteredObjectType, CorePluginData,
  PrintTransportDef, PrintTransportJob, TransportPanelHost, TransportRender,
} from '../../core/dist/index.js';
