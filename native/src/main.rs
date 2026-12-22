#[cfg(windows)]
mod acl;
#[cfg(windows)]
mod common;
#[cfg(windows)]
mod desktop;
#[cfg(windows)]
mod pipe;
#[cfg(windows)]
mod process;

#[cfg(windows)]
fn run(args: &[std::ffi::OsString]) -> Option<String> {
    let command = args.first()?.to_str()?;
    let rest = &args[1..];
    let number = |index: usize| rest.get(index)?.to_str()?.parse::<u32>().ok();
    match (command, rest.len()) {
        ("version", 0) => Some(format!("\"{}\"", env!("CARGO_PKG_VERSION"))),
        ("process-start", 1) => process::start(number(0)?),
        ("process-ancestry", 2) => process::ancestry(number(0)?, number(1)?),
        ("process-paths", 1) => process::paths(rest[0].to_str()?),
        ("processes", 0) => process::list(None),
        ("processes", 1) => process::list(Some(rest[0].to_str()?)),
        ("windows", 0) => desktop::windows(),
        ("desktop-pipes", 1) => desktop::pipes(number(0)?),
        ("user-setting", 1) => common::user_setting(&rest[0]),
        ("private-state", 3) => acl::private_state(&rest[0], rest[1].to_str()?, rest[2].to_str()?),
        ("private-batch", 1) => acl::private_batch(&rest[0]),
        ("authority", 3) => acl::authority(&rest[0], rest[1].to_str()?, rest[2].to_str()?),
        ("pipe-protect", 2) => pipe::protect(rest[0].to_str()?, number(1)?),
        _ => None,
    }
}

#[cfg(windows)]
fn main() {
    use std::io::Write;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let written = run(&args).is_some_and(|text| {
        let mut output = std::io::stdout().lock();
        output.write_all(text.as_bytes()).and_then(|_| output.flush()).is_ok()
    });
    std::process::exit(if written { 0 } else { 1 });
}

#[cfg(not(windows))]
fn main() {
    std::process::exit(1);
}
