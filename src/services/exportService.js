const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const {
  queryDetailedDistributions,
  getSingleDistributorReport,
  getAssistanceTypeReport,
  getBulkAssignmentsReport,
} = require('./reportService');

async function buildExcelReportBuffer(queryParams = {}) {
  const reportType = String(queryParams.reportType || 'distributions');
  let title = 'تقرير التوزيعات والمساعدات - منظومة أمانة';
  let rows = [];
  let totalsDelivered = 0;

  if (reportType === 'distributor-detail' && queryParams.distributorId) {
    const rep = await getSingleDistributorReport(queryParams.distributorId, { ...queryParams, page: 1, limit: 200 });
    title = `تقرير المندوب: ${rep.distributor.name} (${rep.distributor.code})`;
    rows = rep.distributions.items;
    totalsDelivered = rep.distributions.totals.totalDeliveredAmount;
  } else if (reportType === 'assistance-type' && queryParams.assistanceType) {
    const rep = await getAssistanceTypeReport(queryParams.assistanceType, { ...queryParams, page: 1, limit: 200 });
    title = `تقرير المساعدات حسب النوع: ${rep.labelAr}`;
    rows = rep.distributions.items;
    totalsDelivered = rep.distributions.totals.totalDeliveredAmount;
  } else if (reportType === 'bulk-assignments') {
    const bulkRows = await getBulkAssignmentsReport(queryParams);
    const wb = new ExcelJS.Workbook();
    wb.creator = 'AMANA System';
    const ws = wb.addWorksheet('تقرير التكليفات الجماعية', {
      views: [{ rightToLeft: true }],
    });

    ws.mergeCells('A1:I1');
    const titleCell = ws.getCell('A1');
    titleCell.value = 'تقرير التكليفات الجماعية والمستحقين - منظومة أمانة';
    titleCell.font = { size: 14, bold: true, color: { argb: 'FF0F3D6E' } };
    titleCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const headers = [
      'مرجع التكليف',
      'التاريخ',
      'نوع المساعدة',
      'المندوب',
      'عدد المستفيدين',
      'الإجمالي المعتمد',
      'المنصرف الفعلي',
      'المكتمل / قيد التنفيذ',
      'الحالة',
    ];
    const headerRow = ws.addRow(headers);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F3D6E' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    });

    for (const r of bulkRows) {
      const isInKind = r.unitType === 'in_kind';
      ws.addRow([
        r.reference,
        r.assignmentDate ? new Date(r.assignmentDate).toISOString().slice(0, 10) : '',
        r.assistanceTypeLabelAr,
        r.distributorName,
        r.totalBeneficiaries,
        isInKind ? `${r.totalQuantity} ${r.unitLabel}` : `${r.totalAmount.toFixed(2)} ج.م`,
        isInKind ? `${r.distributedQuantity} ${r.unitLabel}` : `${r.distributedAmount.toFixed(2)} ج.م`,
        `${r.completedCount} / ${r.pendingCount}`,
        r.status,
      ]);
    }
    ws.columns.forEach((col) => {
      col.width = 20;
    });
    return wb.xlsx.writeBuffer();
  } else {
    const rep = await queryDetailedDistributions({ ...queryParams, page: 1, limit: 200 });
    rows = rep.items;
    totalsDelivered = rep.totals.totalDeliveredAmount;
  }

  const wb = new ExcelJS.Workbook();
  wb.creator = 'AMANA System';
  const ws = wb.addWorksheet('تقرير أمانة', {
    views: [{ rightToLeft: true }],
  });

  ws.mergeCells('A1:J1');
  const titleCell = ws.getCell('A1');
  titleCell.value = title;
  titleCell.font = { size: 14, bold: true, color: { argb: 'FF0F3D6E' } };
  titleCell.alignment = { horizontal: 'right', vertical: 'middle' };

  const headers = [
    'المرجع',
    'التاريخ',
    'المستفيد',
    'المندوب',
    'مرجع التكليف',
    'نوع المساعدة',
    'المخصص (ج.م / كمية)',
    'المنصرف الفعلي',
    'التحقق',
    'رقم الإيصال',
  ];

  const headerRow = ws.addRow(headers);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F3D6E' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  for (const r of rows) {
    const isInKind = r.unitType === 'in_kind';
    const row = ws.addRow([
      r.reference,
      r.date ? new Date(r.date).toISOString().slice(0, 10) : '',
      r.beneficiaryName,
      r.distributorName,
      r.assignmentReference || '-',
      r.assistanceTypeLabelAr,
      isInKind ? `${r.allocatedQuantity} ${r.unitLabel}` : Number(r.allocatedAmount || 0),
      isInKind ? `${r.deliveredQuantity} ${r.unitLabel}` : Number(r.deliveredAmount || 0),
      r.verificationMethod,
      r.receiptNumber || '-',
    ]);
    if (!isInKind) {
      row.getCell(7).numFmt = '#,##0.00 "ج.م"';
      row.getCell(8).numFmt = '#,##0.00 "ج.م"';
    }
  }

  const totalsRow = ws.addRow([
    'الإجمالي',
    '',
    `عدد السجلات: ${rows.length}`,
    '',
    '',
    '',
    rows.reduce((s, r) => s + Number(r.allocatedAmount || 0), 0),
    Number(totalsDelivered),
    '',
    '',
  ]);
  totalsRow.font = { bold: true };
  totalsRow.getCell(7).numFmt = '#,##0.00 "ج.م"';
  totalsRow.getCell(8).numFmt = '#,##0.00 "ج.م"';

  ws.columns.forEach((col) => {
    col.width = 20;
  });

  return wb.xlsx.writeBuffer();
}

async function buildPdfReportBuffer(queryParams = {}) {
  const rep = await queryDetailedDistributions({ ...queryParams, page: 1, limit: 150 });
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(16).text('AMANA - Distribution & Financial Report', { align: 'left' });
    doc.moveDown(0.5);
    doc.fontSize(10).text(`Generated: ${new Date().toISOString()}`);
    doc.text(`Total Delivered Amount: ${rep.totals.totalDeliveredAmount.toFixed(2)} EGP`);
    if (rep.totals.totalDeliveredQuantity > 0) {
      doc.text(`Total In-Kind Units Delivered: ${rep.totals.totalDeliveredQuantity}`);
    }
    doc.text(`Total Records: ${rep.items.length}`);
    doc.moveDown(1);

    for (const r of rep.items) {
      const valueText =
        r.unitType === 'in_kind'
          ? `${r.deliveredQuantity} ${r.unitLabel || 'Units'}`
          : `${Number(r.deliveredAmount || 0).toFixed(2)} EGP`;
      doc
        .fontSize(9)
        .text(
          `${r.reference} | ${r.assistanceType} | Value: ${valueText} | Status: ${r.status} | Receipt: ${r.receiptNumber || '-'}`
        );
    }

    doc.end();
  });
}

async function buildReceiptPdfBuffer(receipt) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A5', margin: 30 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const isInKind = receipt.unitType === 'in_kind';
    doc.fontSize(16).text('AMANA - Electronic Disbursement Receipt', { align: 'center' });
    doc.moveDown(1);
    doc.fontSize(11).text(`Receipt Number: ${receipt.receiptNumber}`);
    doc.text(`Transaction Reference: ${receipt.transactionReference}`);
    if (receipt.assignmentReference) {
      doc.text(`Assignment Reference: ${receipt.assignmentReference}`);
    }
    doc.text(`Beneficiary: ${receipt.beneficiaryName}`);
    doc.text(`Assistance Type: ${receipt.assistanceType}`);
    doc.text(
      isInKind
        ? `Delivered Quantity: ${Number(receipt.quantity || 0)} units`
        : `Amount: ${Number(receipt.amount || 0).toFixed(2)} EGP`
    );
    doc.text(`Distributor: ${receipt.distributorName}`);
    doc.text(`Verification Method: ${receipt.verificationMethod}`);
    doc.text(`Issued At: ${new Date(receipt.issuedAt).toISOString()}`);
    doc.end();
  });
}

module.exports = {
  buildExcelReportBuffer,
  buildPdfReportBuffer,
  buildReceiptPdfBuffer,
};
