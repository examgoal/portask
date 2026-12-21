// Runs a deployed bundle of a plain function in a process of its own, like Lambda does.
const [file, event] = process.argv.slice(2)
const { handler } = await import(file)
const context = {
  awsRequestId: "r",
  invokedFunctionArn: "arn:aws:lambda:eu-west-1:123456789012:function:shop_prod_x:live",
}
process.stdout.write(JSON.stringify(await handler(JSON.parse(event), context)))
