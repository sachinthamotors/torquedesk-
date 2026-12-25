function calculateTaxLines(lines, mode) {
  if (!["disabled", "inclusive", "exclusive"].includes(mode)) {
    throw new Error("Tax mode is invalid.");
  }
  let subtotal = 0;
  let taxTotal = 0;
  let total = 0;
  const items = lines.map(line => {
    const amount = line.amount;
    const taxPercent = line.taxPercent;
    if (!Number.isSafeInteger(amount) || amount < 0 ||
        !Number.isSafeInteger(taxPercent) || taxPercent < 0 || taxPercent > 100) {
      throw new Error("Tax line amount or rate is invalid.");
    }
    let netAmount = amount;
    let taxAmount = 0;
    let grossAmount = amount;
    if (mode === "exclusive" && taxPercent > 0) {
      taxAmount = Math.round(amount * taxPercent / 100);
      grossAmount += taxAmount;
    } else if (mode === "inclusive" && taxPercent > 0) {
      taxAmount = Math.round(amount * taxPercent / (100 + taxPercent));
      netAmount -= taxAmount;
    }
    if (!Number.isSafeInteger(grossAmount)) throw new Error("Tax-inclusive amount exceeds the allowed limit.");
    subtotal += netAmount;
    taxTotal += taxAmount;
    total += grossAmount;
    return { subtotal: netAmount, taxAmount, total: grossAmount };
  });
  if (![subtotal, taxTotal, total].every(Number.isSafeInteger)) {
    throw new Error("Tax totals exceed the allowed limit.");
  }
  return { subtotal, taxTotal, total, items };
}

function allocateReturnedAmount(lineAmount, lineQuantity, alreadyReturnedQuantity, alreadyReturnedAmount, returnQuantity) {
  if (![lineAmount, lineQuantity, alreadyReturnedQuantity, alreadyReturnedAmount, returnQuantity]
    .every(Number.isSafeInteger) ||
      lineAmount < 0 || lineQuantity < 1 || alreadyReturnedQuantity < 0 ||
      alreadyReturnedAmount < 0 || returnQuantity < 1 ||
      alreadyReturnedQuantity + returnQuantity > lineQuantity) {
    throw new Error("Returned amount allocation is invalid.");
  }
  const cumulativeAmount = alreadyReturnedQuantity + returnQuantity === lineQuantity
    ? lineAmount
    : Math.round(lineAmount * (alreadyReturnedQuantity + returnQuantity) / lineQuantity);
  return cumulativeAmount - alreadyReturnedAmount;
}

globalThis.TorqueDeskTax = { calculateTaxLines, allocateReturnedAmount };
