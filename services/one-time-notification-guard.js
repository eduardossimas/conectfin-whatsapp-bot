export function createOneTimeNotificationGuard() {
  const notifiedContacts = new Set();
  const notifyingContacts = new Set();

  function getContactKey(phone) {
    const key = String(phone || "").replace(/\D/g, "");
    if (!key) throw new TypeError("É necessário informar um telefone válido");
    return key;
  }

  return {
    async sendOnce(phone, sendNotification) {
      const contactKey = getContactKey(phone);
      if (notifiedContacts.has(contactKey) || notifyingContacts.has(contactKey)) {
        return false;
      }

      notifyingContacts.add(contactKey);
      try {
        await sendNotification();
        notifiedContacts.add(contactKey);
        return true;
      } finally {
        notifyingContacts.delete(contactKey);
      }
    },
    clear(phone) {
      notifiedContacts.delete(getContactKey(phone));
    },
  };
}
