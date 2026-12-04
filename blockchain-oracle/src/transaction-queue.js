
function createTransactionQueue() {
  let tail = Promise.resolve();

  return function runTransaction(task) {
    const result = tail.then(task);
    tail = result.catch(() => {});

    return result;
  };
}

module.exports = {
  createTransactionQueue,
};
