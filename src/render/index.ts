export {
  OFFLINE_REPORT_CSP,
  assembleSingleFileHtml,
  clearReportAssetCache,
  escapeHtml,
  loadReportAsset,
  resolveReportAssetsDir,
  serializeJsonForScript,
  writeHtmlReport,
  type HtmlDocumentParts,
} from "./bundle.js";

export {
  AnalysisWaveformCollector,
  CornerEnvelopeAccumulator,
  DEFAULT_ENVELOPE_GRID_POINTS,
  DEFAULT_MAX_AC_PLOT_POINTS,
  DEFAULT_MAX_TRAN_PLOT_POINTS,
  buildHistogramData,
  buildHistogramsFromResults,
  buildTornadoData,
  buildTornadosFromResult,
  downsampleRealSeries,
  extractProbeTrace,
  renderHistogramSvg,
  renderTornadoSvg,
  renderWaveformSvg,
  type CornerEnvelopeAccumulatorOptions,
  type DownsampledSeriesResult,
  type ExtractProbeTraceOptions,
  type ExtractedProbeTrace,
  type HistogramBin,
  type HistogramChartData,
  type TornadoBarItem,
  type TornadoChartData,
} from "./charts.js";

export {
  hasJointAnalysisContent,
  renderConditionalBoundarySvg,
  renderJointAnalysisSection,
  renderJointHeatmapSvg,
  renderJointWorstCaseBlock,
  type JointHeatmapColorMode,
} from "./joint-charts.js";

export {
  hasParetoContent,
  paretoObjectiveLabel,
  renderParetoScatterSvg,
  renderParetoSection,
  renderParetoSolutionDetail,
  renderParetoTradeoffTable,
  resolveSelectedParetoSolution,
  type ParetoAxisMode,
  type RenderParetoScatterOptions,
} from "./pareto-charts.js";

export {
  hasFaultInjectionContent,
  renderFaultHtmlSection,
  renderFaultStandaloneHtml,
  renderFaultSummarySvg,
  type RenderFaultStandaloneHtmlOptions,
} from "./fault-charts.js";

export {
  buildDecisionMarkdownSummary,
  buildDecisionSummaryCards,
  renderDecisionSummaryBlock,
  type DecisionCardItem,
  type DecisionCardTone,
} from "./decision-summary.js";

export {
  buildReportPayload,
  renderHtmlReport,
  type CompactSweepStats,
  type RenderHtmlReportOptions,
  type ReportPayload,
  type ReportPayloadComparison,
} from "./report.js";
