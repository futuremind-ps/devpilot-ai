// Artillery processor: unique throwaway identity per virtual user.
module.exports = {
  makeIdentity(context, _events, done) {
    const uniq = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    context.vars.email = `artillery-${uniq}@example.test`;
    return done();
  },
};
