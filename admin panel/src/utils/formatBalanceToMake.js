export const formatBalanceToMake = (balanceToMake) => {
  const balance = Number(balanceToMake);
  
  if (!Number.isFinite(balance)) {
    return { value: '-', className: '' };
  }
  
  if (balance === 0) {
    return { value: '0', className: 'text-success' };
  }
  
  if (balance > 0) {
    return { value: balance.toString(), className: 'text-warning' };
  }
  
  // balance < 0
  return { value: balance.toString(), className: 'text-danger' };
};
