import * as XLSXStyle from "xlsx-js-style";
import JSZip from "jszip";
import { getCompanyAttendanceForMonth, formatAttendanceTime, type MonthlyReportDay } from "./attendance";

/**
 * One color/style per day-kind, shared between every data cell of that
 * kind so the whole sheet reads consistently at a glance - the exact same
 * `kind` classification getCompanyAttendanceForMonth already computed
 * (Present/Absent/Half Day/Week Off/Holiday/Paid leave/Unpaid leave), not
 * a second guess at what a cell means. Applied to all four of a day's
 * columns (Status/Clock In/Clock Out/Hours), so a whole day's block reads
 * as one color at a glance.
 */
const KIND_STYLE: Record<MonthlyReportDay["kind"], { fill: string; font: string }> = {
  present: { fill: "C6EFCE", font: "006100" },
  "half-day": { fill: "FFEB9C", font: "9C6500" },
  absent: { fill: "FFC7CE", font: "9C0006" },
  "week-off": { fill: "D9D9D9", font: "595959" },
  holiday: { fill: "E4DFEC", font: "5F497A" },
  "leave-paid": { fill: "BDD7EE", font: "1F4E78" },
  "leave-lop": { fill: "FCE4D6", font: "C65911" },
  blank: { fill: "F2F2F2", font: "A6A6A6" },
};

const thinBorder = { style: "thin", color: { rgb: "D1D5DB" } };
const cellBorder = { top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder };

function dayCellStyle(kind: MonthlyReportDay["kind"], bold = false) {
  const c = KIND_STYLE[kind];
  return {
    fill: { fgColor: { rgb: c.fill } },
    font: { color: { rgb: c.font }, sz: 10, bold },
    alignment: { horizontal: "center", vertical: "center" },
    border: cellBorder,
  };
}

const headerStyle = {
  fill: { fgColor: { rgb: "1F2937" } },
  font: { color: { rgb: "FFFFFF" }, bold: true, sz: 10 },
  alignment: { horizontal: "center", vertical: "center", wrapText: true },
  border: cellBorder,
};

const subHeaderStyle = {
  fill: { fgColor: { rgb: "374151" } },
  font: { color: { rgb: "FFFFFF" }, bold: true, sz: 9 },
  alignment: { horizontal: "center", vertical: "center" },
  border: cellBorder,
};

const identityColStyle = {
  fill: { fgColor: { rgb: "F3F4F6" } },
  font: { color: { rgb: "111827" }, bold: false, sz: 10 },
  alignment: { horizontal: "left", vertical: "center" },
  border: cellBorder,
};

const totalWorkingDaysStyle = {
  fill: { fgColor: { rgb: "111827" } },
  font: { color: { rgb: "FFFFFF" }, bold: true, sz: 10 },
  alignment: { horizontal: "center", vertical: "center" },
  border: cellBorder,
};

const titleStyle = {
  font: { bold: true, sz: 14, color: { rgb: "111827" } },
};

const SUB_COLS = ["Status", "Clock In", "Clock Out", "Hours"];
const COLS_PER_DAY = SUB_COLS.length;
const IDENTITY_HEADERS = ["Sr. No.", "Employee Name", "Employee ID", "Department", "Designation"];
const IDENTITY_COLS = IDENTITY_HEADERS.length;

function formatHours(workedSeconds: number | null): string {
  if (workedSeconds === null || workedSeconds <= 0) return "-";
  const h = Math.floor(workedSeconds / 3600);
  const m = Math.floor((workedSeconds % 3600) / 60);
  return `${h}h ${m}m`;
}

function totalWorkingDays(days: MonthlyReportDay[]): number {
  return days.filter((d) => d.kind !== "week-off" && d.kind !== "holiday" && d.kind !== "blank").length;
}

/**
 * Injects a real frozen-pane into the generated .xlsx's first worksheet.
 * Neither `xlsx` nor `xlsx-js-style` can WRITE freeze panes (confirmed -
 * there is no xSplit/ySplit/topLeftCell writer support anywhere in the
 * bundled library; setting `ws['!sheetViews']` is silently ignored on
 * write). An .xlsx file is just a zip of XML files, so this unzips the
 * generated workbook, patches the one <sheetView> element to add the
 * standard OOXML <pane> freeze definition, and re-zips it - the same
 * well-known workaround every SheetJS community-edition user relies on
 * for this exact limitation.
 */
async function addFreezePane(wbArrayBuffer: ArrayBuffer, sheetFile: string, xSplit: number, ySplit: number, topLeftCell: string): Promise<Blob> {
  const zip = await JSZip.loadAsync(wbArrayBuffer);
  const entry = zip.file(sheetFile);
  if (!entry) return new Blob([wbArrayBuffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });

  const xml = await entry.async("string");

  // A genuine Excel-saved file with BOTH axes frozen (xSplit and ySplit
  // both nonzero - this report freezes 5 identity columns AND 3 header
  // rows at once, unlike the single-column freeze used before) always
  // defines a <selection> for all three non-corner panes (topRight,
  // bottomLeft, bottomRight), each with its own scroll/active-cell
  // position. Without those position hints, a pane has nothing telling it
  // where it should be scrolled to and can render as if it were still at
  // column A - confirmed as the real, missing piece by comparing against
  // what Excel itself writes for this exact two-axis freeze case.
  const colMatch = /^([A-Z]+)(\d+)$/.exec(topLeftCell);
  const topLeftColLetters = colMatch ? colMatch[1] : "A";
  const topLeftRowNum = colMatch ? colMatch[2] : "1";
  const topRightCell = `${topLeftColLetters}1`;
  const bottomLeftCell = `A${topLeftRowNum}`;

  const paneXml =
    `<pane xSplit="${xSplit}" ySplit="${ySplit}" topLeftCell="${topLeftCell}" activePane="bottomRight" state="frozen"/>` +
    `<selection pane="topRight" activeCell="${topRightCell}" sqref="${topRightCell}"/>` +
    `<selection pane="bottomLeft" activeCell="${bottomLeftCell}" sqref="${bottomLeftCell}"/>` +
    `<selection pane="bottomRight" activeCell="${topLeftCell}" sqref="${topLeftCell}"/>`;

  let patched: string;
  if (/<sheetView([^>]*)\/>/.test(xml)) {
    patched = xml.replace(/<sheetView([^>]*)\/>/, (_m, attrs) => `<sheetView${attrs}>${paneXml}</sheetView>`);
  } else if (/<\/sheetView>/.test(xml)) {
    patched = xml.replace(/<\/sheetView>/, `${paneXml}</sheetView>`);
  } else {
    patched = xml;
  }
  zip.file(sheetFile, patched);

  return zip.generateAsync({ type: "blob", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Builds and downloads one Excel file for the whole company's attendance
 * for one calendar month, laid out as a classic HR attendance register -
 * one ROW per employee (Sr. No., Employee Name, Employee ID, Department,
 * Designation), one COLUMN GROUP per calendar day (Status / Clock In /
 * Clock Out / Hours), plus a Total Working Days column at the end. All
 * the underlying data comes from ONE batched fetch
 * (getCompanyAttendanceForMonth) - this function only turns it into a
 * styled, scroll-friendly worksheet, it does no further querying of its
 * own.
 */
export async function exportMonthlyAttendanceReport(yearMonth: string): Promise<void> {
  const { daysInMonth, employees } = await getCompanyAttendanceForMonth(yearMonth);

  const [yearStr, monthStr] = yearMonth.split("-");
  const monthLabel = new Date(Number(yearStr), Number(monthStr) - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" });

  const TITLE_ROW = 0;
  const HEADER_ROW = 1; // identity headers + "Day N (Weekday)" per day block + "Total Working Days"
  const SUBHEADER_ROW = 2; // Status/Clock In/Clock Out/Hours per day block
  const FIRST_DATA_ROW = 3;
  const totalWorkingDaysCol = IDENTITY_COLS + daysInMonth * COLS_PER_DAY;

  const aoa: string[][] = [];
  aoa[TITLE_ROW] = [`Company Attendance — ${monthLabel}`];
  aoa[HEADER_ROW] = [...IDENTITY_HEADERS];
  aoa[SUBHEADER_ROW] = IDENTITY_HEADERS.map(() => "");

  for (let d = 1; d <= daysInMonth; d++) {
    const dow = new Date(Number(yearStr), Number(monthStr) - 1, d).toLocaleDateString("en-US", { weekday: "short" });
    aoa[HEADER_ROW].push(`${d} (${dow})`, "", "", "");
    aoa[SUBHEADER_ROW].push(...SUB_COLS);
  }
  aoa[HEADER_ROW].push("Total Working Days");
  aoa[SUBHEADER_ROW].push("");

  employees.forEach((emp, i) => {
    const row: string[] = [String(i + 1), emp.fullName, emp.employeeId, emp.department, emp.designation];
    for (let d = 1; d <= daysInMonth; d++) {
      const day = emp.days[d - 1];
      row.push(
        day?.label ?? "-",
        formatAttendanceTime(day?.checkInTime),
        formatAttendanceTime(day?.checkOutTime),
        formatHours(day?.workedSeconds ?? null)
      );
    }
    row.push(String(totalWorkingDays(emp.days)));
    aoa[FIRST_DATA_ROW + i] = row;
  });

  const ws = XLSXStyle.utils.aoa_to_sheet(aoa);

  ws["A1"].s = titleStyle;

  // Identity column headers span the header + sub-header rows vertically
  for (let c = 0; c < IDENTITY_COLS; c++) {
    const headerRef = XLSXStyle.utils.encode_cell({ r: HEADER_ROW, c });
    if (ws[headerRef]) ws[headerRef].s = headerStyle;
    const subRef = XLSXStyle.utils.encode_cell({ r: SUBHEADER_ROW, c });
    if (!ws[subRef]) ws[subRef] = { t: "s", v: "" };
    ws[subRef].s = headerStyle;
  }

  // Total Working Days header spans both header rows
  for (let r = HEADER_ROW; r <= SUBHEADER_ROW; r++) {
    const ref = XLSXStyle.utils.encode_cell({ r, c: totalWorkingDaysCol });
    if (!ws[ref]) ws[ref] = { t: "s", v: "" };
    ws[ref].s = totalWorkingDaysStyle;
  }

  // Per-day header + sub-header blocks
  for (let d = 0; d < daysInMonth; d++) {
    const base = IDENTITY_COLS + d * COLS_PER_DAY;
    for (let c = base; c < base + COLS_PER_DAY; c++) {
      const headerRef = XLSXStyle.utils.encode_cell({ r: HEADER_ROW, c });
      if (ws[headerRef]) ws[headerRef].s = headerStyle;
      const subRef = XLSXStyle.utils.encode_cell({ r: SUBHEADER_ROW, c });
      if (ws[subRef]) ws[subRef].s = subHeaderStyle;
    }
  }

  // Data rows
  employees.forEach((emp, i) => {
    const rowIdx = FIRST_DATA_ROW + i;
    for (let c = 0; c < IDENTITY_COLS; c++) {
      const ref = XLSXStyle.utils.encode_cell({ r: rowIdx, c });
      if (ws[ref]) ws[ref].s = identityColStyle;
    }
    for (let d = 0; d < daysInMonth; d++) {
      const base = IDENTITY_COLS + d * COLS_PER_DAY;
      const kind = emp.days[d]?.kind ?? "blank";
      for (let j = 0; j < COLS_PER_DAY; j++) {
        const ref = XLSXStyle.utils.encode_cell({ r: rowIdx, c: base + j });
        if (ws[ref]) ws[ref].s = dayCellStyle(kind, j === 0);
      }
    }
    const totalRef = XLSXStyle.utils.encode_cell({ r: rowIdx, c: totalWorkingDaysCol });
    if (ws[totalRef]) ws[totalRef].s = { ...totalWorkingDaysStyle, fill: { fgColor: { rgb: "E5E7EB" } }, font: { ...totalWorkingDaysStyle.font, color: { rgb: "111827" } } };
  });

  // Merges: each day's header spans its 4 columns; identity + Total Working
  // Days headers span the two header rows. The title is deliberately NOT
  // merged across the whole row - a merged cell that straddles the frozen-
  // column boundary (it would need to span both the frozen identity
  // columns and the scrollable day columns at once) is a well-known cause
  // of corrupted/duplicated-looking rendering in Excel when a freeze pane
  // is active. Leaving A1 as a single unmerged cell gets the identical
  // visual result instead - its text overflows into the empty cells next
  // to it exactly as a merge would display, with no merge object to
  // conflict with the freeze.
  ws["!merges"] = [
    ...Array.from({ length: IDENTITY_COLS }, (_, c) => ({ s: { r: HEADER_ROW, c }, e: { r: SUBHEADER_ROW, c } })),
    { s: { r: HEADER_ROW, c: totalWorkingDaysCol }, e: { r: SUBHEADER_ROW, c: totalWorkingDaysCol } },
    ...Array.from({ length: daysInMonth }, (_, d) => {
      const base = IDENTITY_COLS + d * COLS_PER_DAY;
      return { s: { r: HEADER_ROW, c: base }, e: { r: HEADER_ROW, c: base + COLS_PER_DAY - 1 } };
    }),
  ];

  ws["!cols"] = [
    { wch: 6 },
    { wch: 20 },
    { wch: 12 },
    { wch: 14 },
    { wch: 22 },
    ...Array.from({ length: daysInMonth }, () => [{ wch: 13 }, { wch: 10 }, { wch: 10 }, { wch: 9 }]).flat(),
    { wch: 14 },
  ];
  ws["!rows"] = [{ hpt: 22 }, { hpt: 20 }, { hpt: 16 }];

  const legendRows: string[][] = [
    ["Label", "Meaning"],
    ["Present / Checked In", "Employee clocked in that day"],
    ["Half Day", "Worked less than the required minimum hours"],
    ["Absent", "No clock-in, no approved leave, not a Week Off or Holiday"],
    ["Week Off", "Scheduled weekly off day for that employee's shift"],
    ["Holiday", "Company holiday"],
    ["EL (Paid) / CL (Paid)", "Approved Earned/Casual Leave, covered by available balance"],
    ["EL (LOP) / CL (LOP)", "Approved Earned/Casual Leave beyond available balance - unpaid"],
    ["-", "Before the employee joined, or a future date not yet reached"],
    ["Clock In / Clock Out", "Actual recorded timestamps for that day, blank if not applicable"],
    ["Hours", "Total worked time for that day, derived from Clock In/Out"],
    ["Total Working Days", "Days in the month that were neither a Week Off, a Holiday, nor before joining/in the future - i.e. days the employee was expected to work"],
  ];
  const legendWs = XLSXStyle.utils.aoa_to_sheet(legendRows);
  legendWs["A1"].s = headerStyle;
  legendWs["B1"].s = headerStyle;
  legendWs["!cols"] = [{ wch: 26 }, { wch: 60 }];
  for (let r = 1; r < legendRows.length; r++) {
    const labelRef = XLSXStyle.utils.encode_cell({ r, c: 0 });
    const meaningRef = XLSXStyle.utils.encode_cell({ r, c: 1 });
    if (legendWs[labelRef]) legendWs[labelRef].s = { font: { bold: true, sz: 10 }, border: cellBorder };
    if (legendWs[meaningRef]) legendWs[meaningRef].s = { font: { sz: 10 }, border: cellBorder };
  }

  const wb = XLSXStyle.utils.book_new();
  XLSXStyle.utils.book_append_sheet(wb, ws, "Attendance");
  XLSXStyle.utils.book_append_sheet(wb, legendWs, "Legend");

  const wbArrayBuffer = XLSXStyle.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  // Freeze the 5 identity columns and the 3 header rows, so scrolling right
  // through the month still shows who each row is, and scrolling down
  // still shows which day/metric each column is.
  const topLeftCell = `${XLSXStyle.utils.encode_col(IDENTITY_COLS)}${FIRST_DATA_ROW + 1}`;
  const patchedBlob = await addFreezePane(wbArrayBuffer, "xl/worksheets/sheet1.xml", IDENTITY_COLS, FIRST_DATA_ROW, topLeftCell);
  downloadBlob(patchedBlob, `Company_Attendance_${yearMonth}.xlsx`);
}
