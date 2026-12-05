export const getOneToOneRecipientId = (memberIds, senderId) => {
  if (!Array.isArray(memberIds) || memberIds.length !== 2 || !senderId || !memberIds.includes(senderId)) return null;
  const recipients = memberIds.filter((memberId) => memberId && memberId !== senderId);
  return recipients.length === 1 ? recipients[0] : null;
};
