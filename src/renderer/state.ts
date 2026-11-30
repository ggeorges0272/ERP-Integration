// Übergaben zwischen Seiten, z. B. „Bestellung für dieses Projekt“ → Bestellformular.
export const state = {
  /** Projekt, das ein neues Bestellformular vorbelegt. */
  pendingProjectId: null as number | null,
  /** Projekt und Kunde, die einen neuen Lieferschein vorbelegen. */
  pendingDelivery: null as { projectId: number; customerId: number } | null,
  /** Zuletzt gewählter Mitarbeiter (Projektseite ↔ Wochenzettel). */
  lastEmployeeId: null as number | null,
};
