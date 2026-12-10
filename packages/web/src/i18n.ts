import { useMemo } from 'preact/hooks';
import { useStore } from './store';

/**
 * UI translations. The English text is the key; anything without a translation shows in
 * English. To add a language, add an entry here and an option to LANGUAGES.
 */
export const LANGUAGES: [code: string, label: string][] = [
  ['en', 'English'], ['de', 'Deutsch'], ['fr', 'Français'], ['es', 'Español'], ['it', 'Italiano'],
  ['pt', 'Português'], ['nl', 'Nederlands'], ['ru', 'Русский'], ['ja', '日本語'], ['zh', '中文'],
];

type Dict = Record<string, string>;

// Order: File, New label, Open / import…, Library…, Download .label.json, Templates, Export, Print, Undo, Redo,
// Design, Data, Layers, objects, selected, Front, Back, Document, Name, Label size, Width, Height, Units,
// Background, Sheet layout, Columns, Rows, Gap across, Gap down, Printing, Two-sided, White on black, Cancel,
// Close, Create, Label stock, Start with, Blank label, Search…, Custom size, Save current label, Copies, Records,
// Printer, Printer language, Network printer, System printer, Save to file, Select, Text, Barcode, 2D code,
// Rectangle, Ellipse, Line, Image, Table, Symbol, Margins, Language, Settings
const KEYS = ['File', 'New label', 'Open / import…', 'Library…', 'Download .label.json', 'Templates', 'Export', 'Print', 'Undo', 'Redo',
  'Design', 'Data', 'Layers', 'objects', 'selected', 'Front', 'Back', 'Document', 'Name', 'Label size', 'Width', 'Height', 'Units',
  'Background', 'Sheet layout', 'Columns', 'Rows', 'Gap across', 'Gap down', 'Printing', 'Two-sided (front and back)', 'White on black', 'Cancel',
  'Close', 'Create', 'Label stock', 'Start with', 'Blank label', 'Search…', 'Custom size', 'Save current label', 'Copies', 'Records',
  'Printer', 'Printer language', 'Network printer', 'System printer', 'Save to file', 'Select', 'Text', 'Barcode', '2D code',
  'Rectangle', 'Ellipse', 'Line', 'Image', 'Table', 'Symbol', 'Margins', 'Language', 'Settings'];

const rows: Record<string, string> = {
  de: 'Datei|Neues Etikett|Öffnen / Importieren…|Bibliothek…|.label.json herunterladen|Vorlagen|Exportieren|Drucken|Rückgängig|Wiederholen|Gestaltung|Daten|Ebenen|Objekte|ausgewählt|Vorderseite|Rückseite|Dokument|Name|Etikettengröße|Breite|Höhe|Einheiten|Hintergrund|Bogenlayout|Spalten|Zeilen|Abstand horizontal|Abstand vertikal|Drucken|Zweiseitig (Vorder- und Rückseite)|Weiß auf Schwarz|Abbrechen|Schließen|Erstellen|Etikettenmaterial|Beginnen mit|Leeres Etikett|Suchen…|Eigene Größe|Aktuelles Etikett speichern|Kopien|Datensätze|Drucker|Druckersprache|Netzwerkdrucker|Systemdrucker|In Datei speichern|Auswählen|Text|Barcode|2D-Code|Rechteck|Ellipse|Linie|Bild|Tabelle|Symbol|Ränder|Sprache|Einstellungen',
  fr: 'Fichier|Nouvelle étiquette|Ouvrir / importer…|Bibliothèque…|Télécharger .label.json|Modèles|Exporter|Imprimer|Annuler|Rétablir|Conception|Données|Calques|objets|sélectionné(s)|Recto|Verso|Document|Nom|Taille de l’étiquette|Largeur|Hauteur|Unités|Arrière-plan|Disposition de la planche|Colonnes|Lignes|Écart horizontal|Écart vertical|Impression|Recto-verso|Blanc sur noir|Annuler|Fermer|Créer|Support d’étiquettes|Commencer avec|Étiquette vierge|Rechercher…|Taille personnalisée|Enregistrer l’étiquette|Copies|Enregistrements|Imprimante|Langage d’imprimante|Imprimante réseau|Imprimante système|Enregistrer dans un fichier|Sélectionner|Texte|Code-barres|Code 2D|Rectangle|Ellipse|Ligne|Image|Tableau|Symbole|Marges|Langue|Paramètres',
  es: 'Archivo|Nueva etiqueta|Abrir / importar…|Biblioteca…|Descargar .label.json|Plantillas|Exportar|Imprimir|Deshacer|Rehacer|Diseño|Datos|Capas|objetos|seleccionado(s)|Anverso|Reverso|Documento|Nombre|Tamaño de etiqueta|Ancho|Alto|Unidades|Fondo|Disposición de la hoja|Columnas|Filas|Separación horizontal|Separación vertical|Impresión|Doble cara|Blanco sobre negro|Cancelar|Cerrar|Crear|Material de etiquetas|Empezar con|Etiqueta en blanco|Buscar…|Tamaño personalizado|Guardar etiqueta actual|Copias|Registros|Impresora|Lenguaje de impresora|Impresora de red|Impresora del sistema|Guardar en archivo|Seleccionar|Texto|Código de barras|Código 2D|Rectángulo|Elipse|Línea|Imagen|Tabla|Símbolo|Márgenes|Idioma|Ajustes',
  it: 'File|Nuova etichetta|Apri / importa…|Libreria…|Scarica .label.json|Modelli|Esporta|Stampa|Annulla|Ripeti|Progetto|Dati|Livelli|oggetti|selezionato/i|Fronte|Retro|Documento|Nome|Dimensione etichetta|Larghezza|Altezza|Unità|Sfondo|Disposizione del foglio|Colonne|Righe|Spazio orizzontale|Spazio verticale|Stampa|Fronte-retro|Bianco su nero|Annulla|Chiudi|Crea|Materiale etichette|Inizia con|Etichetta vuota|Cerca…|Dimensione personalizzata|Salva etichetta corrente|Copie|Record|Stampante|Linguaggio stampante|Stampante di rete|Stampante di sistema|Salva su file|Seleziona|Testo|Codice a barre|Codice 2D|Rettangolo|Ellisse|Linea|Immagine|Tabella|Simbolo|Margini|Lingua|Impostazioni',
  pt: 'Ficheiro|Nova etiqueta|Abrir / importar…|Biblioteca…|Transferir .label.json|Modelos|Exportar|Imprimir|Anular|Refazer|Design|Dados|Camadas|objetos|selecionado(s)|Frente|Verso|Documento|Nome|Tamanho da etiqueta|Largura|Altura|Unidades|Fundo|Disposição da folha|Colunas|Linhas|Espaço horizontal|Espaço vertical|Impressão|Frente e verso|Branco sobre preto|Cancelar|Fechar|Criar|Material de etiquetas|Começar com|Etiqueta em branco|Pesquisar…|Tamanho personalizado|Guardar etiqueta atual|Cópias|Registos|Impressora|Linguagem da impressora|Impressora de rede|Impressora do sistema|Guardar em ficheiro|Selecionar|Texto|Código de barras|Código 2D|Retângulo|Elipse|Linha|Imagem|Tabela|Símbolo|Margens|Idioma|Definições',
  nl: 'Bestand|Nieuw etiket|Openen / importeren…|Bibliotheek…|.label.json downloaden|Sjablonen|Exporteren|Afdrukken|Ongedaan maken|Opnieuw|Ontwerp|Gegevens|Lagen|objecten|geselecteerd|Voorzijde|Achterzijde|Document|Naam|Etiketformaat|Breedte|Hoogte|Eenheden|Achtergrond|Vellayout|Kolommen|Rijen|Tussenruimte horizontaal|Tussenruimte verticaal|Afdrukken|Dubbelzijdig|Wit op zwart|Annuleren|Sluiten|Maken|Etiketmateriaal|Beginnen met|Leeg etiket|Zoeken…|Aangepast formaat|Huidig etiket opslaan|Kopieën|Records|Printer|Printertaal|Netwerkprinter|Systeemprinter|Opslaan als bestand|Selecteren|Tekst|Barcode|2D-code|Rechthoek|Ellips|Lijn|Afbeelding|Tabel|Symbool|Marges|Taal|Instellingen',
  ru: 'Файл|Новая этикетка|Открыть / импорт…|Библиотека…|Скачать .label.json|Шаблоны|Экспорт|Печать|Отменить|Повторить|Дизайн|Данные|Слои|объектов|выбрано|Лицевая|Оборотная|Документ|Имя|Размер этикетки|Ширина|Высота|Единицы|Фон|Раскладка листа|Столбцы|Строки|Зазор по горизонтали|Зазор по вертикали|Печать|Двусторонняя|Белое на чёрном|Отмена|Закрыть|Создать|Материал этикеток|Начать с|Пустая этикетка|Поиск…|Свой размер|Сохранить текущую этикетку|Копии|Записи|Принтер|Язык принтера|Сетевой принтер|Системный принтер|Сохранить в файл|Выбор|Текст|Штрихкод|2D-код|Прямоугольник|Эллипс|Линия|Изображение|Таблица|Символ|Поля|Язык|Настройки',
  ja: 'ファイル|新規ラベル|開く / インポート…|ライブラリ…|.label.json をダウンロード|テンプレート|エクスポート|印刷|元に戻す|やり直し|デザイン|データ|レイヤー|オブジェクト|選択中|表面|裏面|ドキュメント|名前|ラベルサイズ|幅|高さ|単位|背景|シートレイアウト|列|行|横の間隔|縦の間隔|印刷|両面|白黒反転|キャンセル|閉じる|作成|ラベル用紙|開始方法|空白のラベル|検索…|カスタムサイズ|現在のラベルを保存|部数|レコード|プリンター|プリンター言語|ネットワークプリンター|システムプリンター|ファイルに保存|選択|テキスト|バーコード|2Dコード|四角形|楕円|線|画像|表|シンボル|余白|言語|設定',
  zh: '文件|新建标签|打开 / 导入…|标签库…|下载 .label.json|模板|导出|打印|撤销|重做|设计|数据|图层|个对象|已选择|正面|背面|文档|名称|标签尺寸|宽度|高度|单位|背景|版面布局|列|行|横向间距|纵向间距|打印|双面|黑底白字|取消|关闭|创建|标签纸|从以下开始|空白标签|搜索…|自定义尺寸|保存当前标签|份数|记录|打印机|打印机语言|网络打印机|系统打印机|保存为文件|选择|文本|条形码|二维码|矩形|椭圆|直线|图像|表格|符号|页边距|语言|设置',
};

const DICT: Record<string, Dict> = Object.fromEntries(
  Object.entries(rows).map(([lang, line]) => {
    const parts = line.split('|');
    if (parts.length !== KEYS.length) throw new Error(`i18n: '${lang}' has ${parts.length} entries, expected ${KEYS.length}`);
    return [lang, Object.fromEntries(KEYS.map((k, i) => [k, parts[i]!]))];
  }),
);

/** Plugin translations (loaded at startup) layered over the built-in ones. */
type PluginPhrases = ReturnType<typeof useStore.getState>['plugins']['phrases'];
const pluginDicts = new WeakMap<PluginPhrases, Record<string, Dict>>();
function pluginDict(phrases: PluginPhrases): Record<string, Dict> {
  let d = pluginDicts.get(phrases);
  if (!d) {
    d = {};
    // Later plugins win for the same string (plugins arrive in load order).
    for (const p of phrases) d[p.lang] = { ...(d[p.lang] ?? {}), ...p.strings };
    pluginDicts.set(phrases, d);
  }
  return d;
}

export const translate = (lang: string, text: string, phrases: PluginPhrases = useStore.getState().plugins.phrases): string =>
  pluginDict(phrases)[lang]?.[text] || DICT[lang]?.[text] || text;

/** Hook returning `t(englishText)` for the active language; re-renders when the language or plugin phrases change. */
export function useT(): (text: string) => string {
  const lang = useStore((s) => s.lang);
  const phrases = useStore((s) => s.plugins.phrases);
  return useMemo(() => (text: string) => translate(lang, text, phrases), [lang, phrases]);
}

/** Built-in languages plus languages added by plugins (a plugin phrase set with a new code and a label). */
export function useLanguages(): [code: string, label: string][] {
  const phrases = useStore((s) => s.plugins.phrases);
  return useMemo(() => {
    const out = [...LANGUAGES];
    for (const p of phrases) if (!out.some(([c]) => c === p.lang)) out.push([p.lang, p.label ?? p.lang]);
    return out;
  }, [phrases]);
}

export const translatedKeys = KEYS;
